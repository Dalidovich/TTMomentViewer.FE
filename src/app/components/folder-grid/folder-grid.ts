import {
  AfterViewInit,
  Component,
  ElementRef,
  Injector,
  OnDestroy,
  OnInit,
  WritableSignal,
  afterNextRender,
  computed,
  effect,
  inject,
  linkedSignal,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, ParamMap, Router, RouterLink } from '@angular/router';
import { Observable, Subject, Subscription, debounceTime } from 'rxjs';
import { FolderDto } from '../../models/folder';
import { MomentDto } from '../../models/moment';
import { PagedList } from '../../models/paged-list';
import { PagedResult } from '../../models/paged-result';
import { SearchScope } from '../../models/search-scope';
import { FolderService } from '../../services/folder.service';
import { GridSnapshot, GridStateService } from '../../services/grid-state.service';
import { MomentService } from '../../services/moment.service';

interface NameParts {
  before: string;
  match: string;
  after: string;
}

interface FolderGridState {
  query: string;
  pinnedScope: SearchScope | null;
  folderList: PagedList<FolderDto>;
  momentList: PagedList<MomentDto>;
}

@Component({
  selector: 'app-folder-grid',
  standalone: true,
  imports: [RouterLink],
  templateUrl: './folder-grid.html',
  styleUrls: ['./folder-grid.scss'],
})
export class FolderGridComponent implements OnInit, AfterViewInit, OnDestroy {
  private static readonly pageSize = 30;
  private static readonly prefetchMargin = 400;
  private static readonly searchDebounce = 300;
  private static readonly emptyList: PagedList<never> = {
    items: [],
    totalCount: null,
    nextPage: 1,
    loading: false,
    failed: false,
    completed: false,
  };

  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly folderService = inject(FolderService);
  private readonly momentService = inject(MomentService);
  private readonly gridState = inject(GridStateService);
  private readonly injector = inject(Injector);

  private readonly sentinel = viewChild.required<ElementRef<HTMLElement>>('sentinel');

  private readonly snapshot = this.findSnapshot();
  private readonly initialState = this.snapshot?.state ?? this.stateFromUrl();

  readonly searchText = signal(this.initialState.query);
  readonly query = signal(this.initialState.query);
  private readonly pinnedScope = signal(this.initialState.pinnedScope);

  readonly folderList = signal(this.initialState.folderList);
  readonly momentList = signal(this.initialState.momentList);

  private readonly autoScope = linkedSignal<number | null, SearchScope>({
    source: () => this.folderList().totalCount,
    computation: (folderCount, previous) => {
      if (folderCount === null) return previous?.value ?? 'folders';

      return folderCount > 0 ? 'folders' : 'moments';
    },
  });

  readonly scope = computed<SearchScope>(() =>
    this.query() ? (this.pinnedScope() ?? this.autoScope()) : 'folders',
  );

  readonly scopeResolved = computed(() => {
    const folders = this.folderList();

    return (
      !this.query() || this.pinnedScope() !== null || folders.totalCount !== null || folders.failed
    );
  });

  readonly activeList = computed<PagedList<unknown>>(() =>
    this.scope() === 'folders' ? this.folderList() : this.momentList(),
  );

  private readonly brokenCovers = signal(new Set<string>());
  private readonly brokenThumbnails = signal(new Set<string>());
  private readonly searchTextChanges = new Subject<string>();
  private readonly requests = new Map<SearchScope, Subscription>();
  private observer: IntersectionObserver | null = null;

  constructor() {
    this.searchTextChanges
      .pipe(debounceTime(FolderGridComponent.searchDebounce), takeUntilDestroyed())
      .subscribe((text) => this.applyQuery(text.trim()));

    this.route.queryParamMap
      .pipe(takeUntilDestroyed())
      .subscribe((params) => this.adoptExternalQuery(params));

    effect(() => {
      const query = this.query();
      const scope = this.scope();

      untracked(() => this.syncUrl(query, scope));
    });
  }

  ngOnInit(): void {
    if (this.snapshot) this.restoreScroll(this.snapshot.scrollY);
    else this.loadFirstPages();
  }

  ngAfterViewInit(): void {
    this.observer = new IntersectionObserver(() => this.loadWhenSentinelNear(), {
      rootMargin: `${FolderGridComponent.prefetchMargin}px`,
    });

    this.observer.observe(this.sentinel().nativeElement);
  }

  ngOnDestroy(): void {
    this.saveSnapshot();
    this.observer?.disconnect();
    this.cancelRequests();
  }

  onSearchInput(event: Event): void {
    this.updateSearchText((event.target as HTMLInputElement).value);
  }

  submitSearch(input: HTMLInputElement): void {
    this.applyQuery(this.searchText().trim());
    input.blur();
  }

  clearSearch(): void {
    this.updateSearchText('');
    this.applyQuery('');
  }

  selectScope(scope: SearchScope): void {
    this.pinnedScope.set(scope);
    window.scrollTo({ top: 0 });
    this.checkSentinelAfterRender();
  }

  retry(): void {
    this.loadNextPage(this.scope(), true);
  }

  nameParts(name: string): NameParts {
    const query = this.query().toLowerCase();
    const lowerName = name.toLowerCase();
    const start = query && lowerName.length === name.length ? lowerName.indexOf(query) : -1;

    if (start < 0) return { before: name, match: '', after: '' };

    const end = start + query.length;

    return { before: name.slice(0, start), match: name.slice(start, end), after: name.slice(end) };
  }

  coverUrl(folder: FolderDto): string {
    return this.folderService.getThumbnailUrl(folder.id);
  }

  hasCover(folder: FolderDto): boolean {
    return folder.coverMomentId !== null && !this.brokenCovers().has(folder.id);
  }

  onCoverError(folderId: string): void {
    this.brokenCovers.update((broken) => new Set(broken).add(folderId));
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

  private updateSearchText(text: string): void {
    this.searchText.set(text);
    this.searchTextChanges.next(text);
  }

  private applyQuery(query: string): void {
    if (query === this.query()) return;

    this.query.set(query);
    if (!query) this.pinnedScope.set(null);

    this.resetPaging();
    this.loadFirstPages();
  }

  private adoptExternalQuery(params: ParamMap): void {
    const query = FolderGridComponent.readQuery(params);

    if (query === this.query()) return;

    this.pinnedScope.set(FolderGridComponent.readScope(params));
    this.updateSearchText(query);
    this.applyQuery(query);
  }

  private syncUrl(query: string, scope: SearchScope): void {
    const current = this.route.snapshot.queryParamMap;
    const q = query || null;
    const scopeParam = query && scope === 'moments' ? scope : null;

    if (current.get('q') === q && current.get('scope') === scopeParam) return;
    if (this.router.currentNavigation()) return;

    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { q, scope: scopeParam },
      replaceUrl: true,
    });
  }

  private findSnapshot(): GridSnapshot<FolderGridState> | null {
    const query = FolderGridComponent.readQuery(this.route.snapshot.queryParamMap);
    const snapshot = this.gridState.get<FolderGridState>(FolderGridComponent.snapshotKey(query));

    return snapshot?.state.query === query ? snapshot : null;
  }

  private stateFromUrl(): FolderGridState {
    const params = this.route.snapshot.queryParamMap;
    const query = FolderGridComponent.readQuery(params);

    return {
      query,
      pinnedScope: query ? FolderGridComponent.readScope(params) : null,
      folderList: FolderGridComponent.emptyList,
      momentList: FolderGridComponent.emptyList,
    };
  }

  private saveSnapshot(): void {
    const query = this.query();
    const key = FolderGridComponent.snapshotKey(query);
    const folderList = this.folderList();
    const momentList = this.momentList();

    if (
      !FolderGridComponent.isRestorable(folderList) ||
      (query && !FolderGridComponent.isRestorable(momentList))
    ) {
      this.gridState.delete(key);
      return;
    }

    this.gridState.save<FolderGridState>(key, {
      query,
      pinnedScope: this.pinnedScope(),
      folderList: { ...folderList, loading: false },
      momentList: { ...momentList, loading: false },
    });
  }

  private resetPaging(): void {
    this.cancelRequests();
    this.folderList.set(FolderGridComponent.emptyList);
    this.momentList.set(FolderGridComponent.emptyList);
  }

  private cancelRequests(): void {
    this.requests.forEach((request) => request.unsubscribe());
    this.requests.clear();
  }

  private loadFirstPages(): void {
    this.loadNextPage('folders');
    this.loadNextPage('moments');
  }

  private loadWhenSentinelNear(): void {
    if (!this.scopeResolved()) return;

    const { top } = this.sentinel().nativeElement.getBoundingClientRect();

    if (top <= window.innerHeight + FolderGridComponent.prefetchMargin) {
      this.loadNextPage(this.scope());
    }
  }

  private checkSentinelAfterRender(): void {
    afterNextRender(() => this.loadWhenSentinelNear(), { injector: this.injector });
  }

  private restoreScroll(scrollY: number): void {
    afterNextRender(
      () => {
        window.scrollTo({ top: scrollY });
        this.loadWhenSentinelNear();
      },
      { injector: this.injector },
    );
  }

  private loadNextPage(scope: SearchScope, retry = false): void {
    const query = this.query();
    const pageSize = FolderGridComponent.pageSize;

    if (scope === 'folders') {
      this.loadPage(scope, this.folderList, retry, (page) =>
        this.folderService.getFolders(page, pageSize, query),
      );
    } else if (query) {
      this.loadPage(scope, this.momentList, retry, (page) =>
        this.momentService.searchMoments(query, page, pageSize),
      );
    }
  }

  private loadPage<T>(
    scope: SearchScope,
    list: WritableSignal<PagedList<T>>,
    retry: boolean,
    fetchPage: (page: number) => Observable<PagedResult<T>>,
  ): void {
    const state = list();

    if (state.loading || state.completed || (state.failed && !retry)) return;

    list.set({ ...state, loading: true, failed: false });

    const request = fetchPage(state.nextPage).subscribe({
      next: (result) => {
        list.update((current) => ({
          items: [...current.items, ...result.items],
          totalCount: result.totalCount,
          nextPage: result.page + 1,
          loading: false,
          failed: false,
          completed: result.page >= result.totalPages,
        }));
        this.checkSentinelAfterRender();
      },
      error: () => {
        list.update((current) => ({ ...current, loading: false, failed: true }));
        this.checkSentinelAfterRender();
      },
    });

    this.requests.set(scope, request);
  }

  private static readQuery(params: ParamMap): string {
    return (params.get('q') ?? '').trim();
  }

  private static readScope(params: ParamMap): SearchScope | null {
    const scope = params.get('scope');

    return scope === 'folders' || scope === 'moments' ? scope : null;
  }

  private static snapshotKey(query: string): string {
    return query ? 'folder-search' : 'folders';
  }

  private static isRestorable(list: PagedList<unknown>): boolean {
    return list.totalCount !== null && !list.failed;
  }
}
