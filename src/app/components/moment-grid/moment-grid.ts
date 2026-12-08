import {
  AfterViewInit,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  OnDestroy,
  OnInit,
  afterNextRender,
  inject,
  signal,
  viewChild,
  viewChildren,
} from '@angular/core';
import { Location } from '@angular/common';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { FolderDto } from '../../models/folder';
import { MomentDto } from '../../models/moment';
import { FolderService } from '../../services/folder.service';
import { GridStateService } from '../../services/grid-state.service';
import { MomentService } from '../../services/moment.service';

interface MomentGridState {
  folder: FolderDto | null;
  moments: MomentDto[];
  nextPage: number;
  completed: boolean;
}

@Component({
  selector: 'app-moment-grid',
  standalone: true,
  imports: [RouterLink],
  templateUrl: './moment-grid.html',
  styleUrls: ['./moment-grid.scss'],
})
export class MomentGridComponent implements OnInit, AfterViewInit, OnDestroy {
  private static readonly pageSize = 30;
  private static readonly prefetchMargin = 400;

  private readonly route = inject(ActivatedRoute);
  private readonly location = inject(Location);
  private readonly folderService = inject(FolderService);
  private readonly momentService = inject(MomentService);
  private readonly gridState = inject(GridStateService);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);

  private readonly page = viewChild.required<ElementRef<HTMLElement>>('page');
  private readonly header = viewChild.required<ElementRef<HTMLElement>>('header');
  private readonly cells = viewChildren<ElementRef<HTMLElement>>('cell');
  private readonly sentinel = viewChild.required<ElementRef<HTMLElement>>('sentinel');

  readonly folderId = this.route.snapshot.paramMap.get('folderId') ?? '';

  private readonly snapshotKey = `moments:${this.folderId}`;
  private readonly snapshot = this.gridState.get<MomentGridState>(this.snapshotKey);

  readonly folder = signal<FolderDto | null>(this.snapshot?.state.folder ?? null);
  readonly moments = signal<MomentDto[]>(this.snapshot?.state.moments ?? []);
  readonly loading = signal(false);
  readonly failed = signal(false);
  readonly missing = signal(false);
  readonly completed = signal(this.snapshot?.state.completed ?? false);
  readonly highlightedId = signal<string | null>(null);

  private readonly brokenThumbnails = signal(new Set<string>());
  private nextPage = this.snapshot?.state.nextPage ?? 1;
  private revealTarget = this.gridState.getLastViewed(this.folderId);
  private observer: IntersectionObserver | null = null;

  ngOnInit(): void {
    if (this.folder() === null) this.loadFolder();

    if (this.snapshot) this.restoreScroll(this.snapshot.scrollY);
    else this.loadNextPage();
  }

  ngAfterViewInit(): void {
    this.observer = new IntersectionObserver(() => this.loadWhenSentinelNear(), {
      rootMargin: `${MomentGridComponent.prefetchMargin}px`,
    });

    this.observer.observe(this.sentinel().nativeElement);
  }

  ngOnDestroy(): void {
    this.saveSnapshot();
    this.observer?.disconnect();
  }

  thumbnailUrl(moment: MomentDto): string {
    return this.momentService.getThumbnailUrl(moment.id);
  }

  hasThumbnail(moment: MomentDto): boolean {
    return !this.brokenThumbnails().has(moment.id);
  }

  onThumbnailError(momentId: string): void {
    this.brokenThumbnails.update((broken) => new Set(broken).add(momentId));
  }

  goBack(): void {
    this.location.back();
  }

  retry(): void {
    this.failed.set(false);
    this.loadNextPage();
  }

  private saveSnapshot(): void {
    if (this.failed() || this.missing() || (this.moments().length === 0 && !this.completed())) {
      this.gridState.delete(this.snapshotKey);
      return;
    }

    this.gridState.save<MomentGridState>(this.snapshotKey, {
      folder: this.folder(),
      moments: this.moments(),
      nextPage: this.nextPage,
      completed: this.completed(),
    });
  }

  private restoreScroll(scrollY: number): void {
    afterNextRender(
      () => {
        window.scrollTo({ top: scrollY });
        this.onRendered();
      },
      { injector: this.injector },
    );
  }

  private checkAfterRender(): void {
    afterNextRender(() => this.onRendered(), { injector: this.injector });
  }

  private onRendered(): void {
    this.advanceReveal();
    this.loadWhenSentinelNear();
  }

  private advanceReveal(): void {
    const target = this.revealTarget;

    if (target === null) return;

    const moments = this.moments();
    const index = moments.findIndex((moment) => moment.id === target.id);

    if (index >= 0) {
      this.endReveal();
      this.reveal(index);
    } else if (this.completed() || moments.length > target.index) {
      this.endReveal();
    } else {
      this.loadNextPage();
    }
  }

  private endReveal(): void {
    this.revealTarget = null;
    this.gridState.clearLastViewed(this.folderId);
  }

  private reveal(index: number): void {
    const cell = this.cells()[index]?.nativeElement;

    if (!cell) return;

    if (!this.isFullyVisible(cell)) cell.scrollIntoView({ block: 'center' });
    this.highlightedId.set(this.moments()[index].id);
  }

  private isFullyVisible(element: HTMLElement): boolean {
    const { top, bottom } = element.getBoundingClientRect();
    const visibleTop = this.header().nativeElement.getBoundingClientRect().bottom;
    const visibleBottom =
      window.innerHeight - parseFloat(getComputedStyle(this.page().nativeElement).paddingBottom);

    return top >= visibleTop && bottom <= visibleBottom;
  }

  private loadWhenSentinelNear(): void {
    const { top } = this.sentinel().nativeElement.getBoundingClientRect();

    if (top <= window.innerHeight + MomentGridComponent.prefetchMargin) this.loadNextPage();
  }

  private loadFolder(): void {
    this.folderService
      .getFolder(this.folderId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (folder) => this.folder.set(folder),
        error: () => this.missing.set(true),
      });
  }

  private loadNextPage(): void {
    if (this.loading() || this.failed() || this.completed() || this.missing()) return;

    this.loading.set(true);

    this.folderService
      .getMoments(this.folderId, this.nextPage, MomentGridComponent.pageSize)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.moments.update((moments) => [...moments, ...result.items]);
          this.loading.set(false);
          this.completed.set(result.page >= result.totalPages);
          this.nextPage = result.page + 1;
          this.checkAfterRender();
        },
        error: (error: { status?: number }) => {
          this.loading.set(false);
          this.endReveal();

          if (error.status === 404) this.missing.set(true);
          else this.failed.set(true);
        },
      });
  }
}
