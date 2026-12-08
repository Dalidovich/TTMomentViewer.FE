import { Injectable, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationStart, Router } from '@angular/router';
import { filter, fromEvent } from 'rxjs';
import { MomentDto } from '../models/moment';

export interface GridSnapshot<T> {
  readonly state: T;
  readonly scrollY: number;
}

@Injectable({ providedIn: 'root' })
export class GridStateService {
  private static readonly maxSnapshots = 20;

  private readonly router = inject(Router);
  private readonly snapshots = new Map<string, GridSnapshot<unknown>>();
  private readonly lastViewed = new Map<string, MomentDto>();

  private lastScrollY = window.scrollY;
  private departureScrollY = window.scrollY;

  constructor() {
    fromEvent(window, 'scroll', { passive: true })
      .pipe(takeUntilDestroyed())
      .subscribe(() => (this.lastScrollY = window.scrollY));

    fromEvent(window, 'popstate')
      .pipe(takeUntilDestroyed())
      .subscribe(() => (this.departureScrollY = this.lastScrollY));

    this.router.events
      .pipe(
        filter(
          (event) => event instanceof NavigationStart && event.navigationTrigger !== 'popstate',
        ),
        takeUntilDestroyed(),
      )
      .subscribe(() => (this.departureScrollY = window.scrollY));
  }

  save<T>(key: string, state: T): void {
    this.snapshots.delete(key);
    this.snapshots.set(key, { state, scrollY: this.departureScrollY });

    if (this.snapshots.size > GridStateService.maxSnapshots) {
      const [oldest] = this.snapshots.keys();

      this.snapshots.delete(oldest);
    }
  }

  get<T>(key: string): GridSnapshot<T> | null {
    return (this.snapshots.get(key) as GridSnapshot<T> | undefined) ?? null;
  }

  delete(key: string): void {
    this.snapshots.delete(key);
  }

  setLastViewed(folderId: string, moment: MomentDto): void {
    this.lastViewed.set(folderId, moment);
  }

  getLastViewed(folderId: string): MomentDto | null {
    return this.lastViewed.get(folderId) ?? null;
  }

  clearLastViewed(folderId: string): void {
    this.lastViewed.delete(folderId);
  }
}
