import {
  Component,
  ElementRef,
  OnDestroy,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { MomentDto } from '../../models/moment';
import { FullscreenService } from '../../services/fullscreen.service';
import { MomentService } from '../../services/moment.service';
import { PlaybackService } from '../../services/playback.service';

interface SeekFeedback {
  id: number;
  forward: boolean;
  label: string;
}

function formatTime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(total / 60);

  return `${minutes}:${String(total % 60).padStart(2, '0')}`;
}

@Component({
  selector: 'app-moment-card',
  standalone: true,
  imports: [RouterLink],
  templateUrl: './moment-card.html',
  styleUrls: ['./moment-card.scss'],
})
export class MomentCardComponent implements OnDestroy {
  private static readonly indicatorDuration = 700;
  private static readonly doubleTapWindow = 250;
  private static readonly longPressDelay = 400;
  private static readonly moveTolerance = 10;
  private static readonly seekStep = 5;
  private static readonly seekFeedbackDuration = 600;
  private static readonly boostRate = 2;

  private readonly fullscreen = inject(FullscreenService);
  private readonly momentService = inject(MomentService);
  private readonly playback = inject(PlaybackService);

  private readonly video = viewChild.required<ElementRef<HTMLVideoElement>>('video');
  private readonly surface = viewChild.required<ElementRef<HTMLElement>>('surface');
  private readonly progressBar = viewChild.required<ElementRef<HTMLElement>>('progressBar');

  readonly moment = input.required<MomentDto>();
  readonly active = input(false);
  readonly preloaded = input(false);

  readonly ended = output<void>();

  readonly soundEnabled = this.playback.soundEnabled;
  readonly autoAdvance = this.playback.autoAdvance;
  readonly failed = signal(false);
  readonly progress = signal(0);
  readonly currentTime = signal(0);
  readonly duration = signal(0);
  readonly indicatorVisible = signal(false);
  readonly boosted = signal(false);
  readonly seekFeedback = signal<SeekFeedback[]>([]);

  readonly boostLabel = `${MomentCardComponent.boostRate}\u00d7`;

  readonly fullscreenActive = this.fullscreen.active;

  readonly currentLabel = computed(() => formatTime(this.currentTime()));
  readonly durationLabel = computed(() => formatTime(this.duration()));

  private readonly source = computed(() =>
    this.preloaded() ? this.momentService.getStreamUrl(this.moment().id) : null,
  );

  private indicatorTimer: ReturnType<typeof setTimeout> | null = null;
  private pressTimer: ReturnType<typeof setTimeout> | null = null;
  private tapTimer: ReturnType<typeof setTimeout> | null = null;
  private seekFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
  private pressPointerId: number | null = null;
  private pressX = 0;
  private pressY = 0;
  private tapCount = 0;
  private seekOffset = 0;
  private seekFeedbackId = 0;
  private scrubbing = false;
  private resumeAfterScrub = false;

  constructor() {
    effect(() => {
      const source = this.source();
      const active = this.active();
      const video = this.video().nativeElement;

      if (video.getAttribute('src') !== source) {
        if (source === null) video.removeAttribute('src');
        else video.setAttribute('src', source);

        video.load();
        this.failed.set(false);
        this.progress.set(0);
        this.currentTime.set(0);
        this.duration.set(0);
      }

      if (active && source !== null) {
        this.play();
        return;
      }

      video.pause();
      if (source !== null) video.currentTime = 0;
      this.progress.set(0);
      this.currentTime.set(0);
      this.hideIndicator();
      this.resetGestures();
    });

    effect(() => {
      this.video().nativeElement.muted = !this.playback.soundEnabled();
    });

    effect(() => {
      const rate = this.playback.playbackRate();
      const video = this.video().nativeElement;

      video.defaultPlaybackRate = rate;
      video.playbackRate = this.boosted() ? MomentCardComponent.boostRate : rate;
    });
  }

  ngOnDestroy(): void {
    this.clearIndicatorTimer();
    this.clearGestureTimers();
  }

  onSurfaceClick(event: MouseEvent): void {
    if (event.detail === 0) this.onSurfaceTap();
  }

  onSurfacePointerDown(event: PointerEvent): void {
    if (!event.isPrimary || event.button !== 0 || !this.active()) return;

    this.clearPressTimer();
    this.clearTapTimer();
    this.pressPointerId = event.pointerId;
    this.pressX = event.clientX;
    this.pressY = event.clientY;
    this.pressTimer = setTimeout(() => this.startBoost(), MomentCardComponent.longPressDelay);
  }

  onSurfacePointerMove(event: PointerEvent): void {
    if (event.pointerId !== this.pressPointerId) return;

    if ((event.buttons & 1) === 0 || (!this.boosted() && this.movedBeyondTolerance(event))) {
      this.cancelPress();
    }
  }

  onSurfacePointerUp(event: PointerEvent): void {
    if (event.pointerId !== this.pressPointerId) return;

    if (this.boosted() || this.movedBeyondTolerance(event)) {
      this.cancelPress();
      return;
    }

    this.pressPointerId = null;
    this.clearPressTimer();
    this.registerTap(event.clientX);
  }

  onSurfacePointerCancel(event: PointerEvent): void {
    if (event.pointerId === this.pressPointerId) this.cancelPress();
  }

  onSurfaceTap(): void {
    if (!this.playback.soundEnabled()) {
      this.playback.enableSound();
      return;
    }

    const video = this.video().nativeElement;

    if (video.paused) {
      this.play();
      return;
    }

    video.pause();
    this.flashIndicator();
  }

  replay(): void {
    this.video().nativeElement.currentTime = 0;
    this.play();
  }

  onFullscreenToggle(): void {
    void this.fullscreen.toggle(this.video().nativeElement);
  }

  onSoundToggle(): void {
    this.playback.toggleSound();
  }

  onLoadedMetadata(): void {
    const video = this.video().nativeElement;

    this.duration.set(Number.isFinite(video.duration) ? video.duration : 0);
  }

  onTimeUpdate(): void {
    if (this.scrubbing) return;

    const video = this.video().nativeElement;

    this.currentTime.set(video.currentTime);
    this.progress.set(video.duration > 0 ? video.currentTime / video.duration : 0);
  }

  onEnded(): void {
    if (!this.active()) return;

    this.ended.emit();
  }

  onError(): void {
    if (this.source() !== null) this.failed.set(true);
  }

  onScrubStart(event: PointerEvent): void {
    const video = this.video().nativeElement;
    if (!Number.isFinite(video.duration) || video.duration <= 0) return;

    this.scrubbing = true;
    this.resumeAfterScrub = !video.paused;
    video.pause();
    this.progressBar().nativeElement.setPointerCapture(event.pointerId);
    this.seek(event);
  }

  onScrubMove(event: PointerEvent): void {
    if (this.scrubbing) this.seek(event);
  }

  onScrubEnd(event: PointerEvent): void {
    if (!this.scrubbing) return;

    const bar = this.progressBar().nativeElement;
    if (bar.hasPointerCapture(event.pointerId)) bar.releasePointerCapture(event.pointerId);

    this.scrubbing = false;
    if (this.resumeAfterScrub) this.play();
  }

  private seek(event: PointerEvent): void {
    const rect = this.progressBar().nativeElement.getBoundingClientRect();
    if (rect.width <= 0) return;

    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    const video = this.video().nativeElement;

    video.currentTime = ratio * video.duration;
    this.currentTime.set(video.currentTime);
    this.progress.set(ratio);
  }

  private movedBeyondTolerance(event: PointerEvent): boolean {
    return (
      Math.hypot(event.clientX - this.pressX, event.clientY - this.pressY) >
      MomentCardComponent.moveTolerance
    );
  }

  private startBoost(): void {
    this.pressTimer = null;
    this.resolveTapSeries();
    this.boosted.set(true);

    if (this.video().nativeElement.paused) this.play();
  }

  private cancelPress(): void {
    this.pressPointerId = null;
    this.clearPressTimer();
    this.boosted.set(false);
    this.resolveTapSeries();
  }

  private registerTap(clientX: number): void {
    this.clearTapTimer();
    this.tapCount += 1;
    if (this.tapCount > 1) this.seekTowards(clientX);

    this.tapTimer = setTimeout(() => this.resolveTapSeries(), MomentCardComponent.doubleTapWindow);
  }

  private resolveTapSeries(): void {
    const singleTap = this.tapCount === 1;

    this.clearTapTimer();
    this.tapCount = 0;
    this.seekOffset = 0;

    if (singleTap) this.onSurfaceTap();
  }

  private seekTowards(clientX: number): void {
    const video = this.video().nativeElement;
    const duration = video.duration;
    if (!Number.isFinite(duration) || duration <= 0) return;

    const rect = this.surface().nativeElement.getBoundingClientRect();
    const direction = clientX < rect.left + rect.width / 2 ? -1 : 1;
    const step = direction * MomentCardComponent.seekStep;
    const target = Math.min(duration, Math.max(0, video.currentTime + step));

    this.seekOffset = Math.sign(this.seekOffset) === direction ? this.seekOffset + step : step;
    video.currentTime = target;
    this.currentTime.set(target);
    this.progress.set(target / duration);
    this.showSeekFeedback(this.seekOffset);
  }

  private showSeekFeedback(offset: number): void {
    this.clearSeekFeedbackTimer();
    this.seekFeedbackId += 1;
    this.seekFeedback.set([
      {
        id: this.seekFeedbackId,
        forward: offset > 0,
        label: `${offset > 0 ? '+' : '\u2212'}${Math.abs(offset)} s`,
      },
    ]);
    this.seekFeedbackTimer = setTimeout(
      () => this.seekFeedback.set([]),
      MomentCardComponent.seekFeedbackDuration,
    );
  }

  private resetGestures(): void {
    this.clearGestureTimers();
    this.pressPointerId = null;
    this.tapCount = 0;
    this.seekOffset = 0;
    this.boosted.set(false);
    this.seekFeedback.set([]);
  }

  private clearGestureTimers(): void {
    this.clearPressTimer();
    this.clearTapTimer();
    this.clearSeekFeedbackTimer();
  }

  private clearPressTimer(): void {
    if (this.pressTimer === null) return;

    clearTimeout(this.pressTimer);
    this.pressTimer = null;
  }

  private clearTapTimer(): void {
    if (this.tapTimer === null) return;

    clearTimeout(this.tapTimer);
    this.tapTimer = null;
  }

  private clearSeekFeedbackTimer(): void {
    if (this.seekFeedbackTimer === null) return;

    clearTimeout(this.seekFeedbackTimer);
    this.seekFeedbackTimer = null;
  }

  private play(): void {
    this.hideIndicator();
    void this.video()
      .nativeElement.play()
      .catch(() => undefined);
  }

  private flashIndicator(): void {
    this.clearIndicatorTimer();
    this.indicatorVisible.set(true);
    this.indicatorTimer = setTimeout(
      () => this.indicatorVisible.set(false),
      MomentCardComponent.indicatorDuration,
    );
  }

  private hideIndicator(): void {
    this.clearIndicatorTimer();
    this.indicatorVisible.set(false);
  }

  private clearIndicatorTimer(): void {
    if (this.indicatorTimer === null) return;

    clearTimeout(this.indicatorTimer);
    this.indicatorTimer = null;
  }
}
