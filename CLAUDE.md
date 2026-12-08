# TTMomentViewer.FE — Frontend for TTMomentViewer

## Overview

Angular 21 standalone application: a mobile-first SPA with a TikTok-style vertical feed of short videos ("moments") served by TTMomentViewer.BE. Three tabs — feed, folder grids, settings. Dark theme only.

## Architecture

```
src/
├── main.ts                          # Bootstrap (standalone)
├── index.html                       # viewport-fit=cover, theme-color
├── styles.scss                      # CSS custom properties + shared page/grid classes
└── app/
    ├── app.config.ts                # Router (scroll restoration disabled) + HttpClient
    ├── app.routes.ts                # Lazy standalone routes
    ├── app.ts / .html / .scss       # Shell: router-outlet + tab bar + swipe between tabs
    ├── models/
    │   ├── folder.ts                # FolderDto
    │   ├── moment.ts                # MomentDto
    │   ├── paged-result.ts          # PagedResult<T>
    │   ├── paged-list.ts            # PagedList<T> — client-side paging state of one list
    │   └── search-scope.ts          # SearchScope = 'folders' | 'moments'
    ├── services/
    │   ├── folder.service.ts        # Folder list (optional name query), single folder, folder moments, cover URL
    │   ├── moment.service.ts        # Single moment, moment name search, stream URL, thumbnail URL
    │   ├── feed.service.ts          # Global feed state: seed, pages, history, active index
    │   ├── grid-state.service.ts    # Grid snapshots (state + scroll offset), last viewed moment per folder
    │   ├── fullscreen.service.ts    # Fullscreen API + landscape orientation lock
    │   ├── playback.service.ts      # Global soundEnabled + playbackRate + autoAdvance signals
    │   └── tab-navigation.service.ts # Tab order, neighbouring tab path for a URL
    └── components/
        ├── tab-bar/                 # Fixed bottom nav, three tabs
        ├── moment-feed/             # Shared scroll-snap feed: observer, positioning, paging
        ├── moment-card/             # One card: video, sound, pause, scrubber, name + folder link
        ├── feed-viewer/             # /feed — thin wrapper over the shuffled global feed
        ├── folder-viewer/           # /folders/:folderId/view/:momentId — sequential folder feed
        ├── folder-grid/             # /folders — infinite-scroll folder grid + folder/moment name search
        ├── moment-grid/             # /folders/:folderId — infinite-scroll moment grid + last viewed reveal
        └── settings/                # /settings — playback speed slider, auto-advance toggle + the site name
```

One component = one folder with three files (`.html`, `.scss`, `.ts`). Empty `.scss` files are kept so the layout stays uniform.

## Routes

| Path | Component | Description |
|---|---|---|
| `/` | — | Redirects to `/feed` |
| `/feed` | `FeedViewerComponent` | Global shuffled feed |
| `/folders` | `FolderGridComponent` | Grid of non-empty folders; `?q=` searches folders and moments, `&scope=moments` selects the moment results |
| `/folders/:folderId` | `MomentGridComponent` | Grid of moments in a folder |
| `/folders/:folderId/view/:momentId` | `FolderViewerComponent` | Sequential feed inside a folder, starting at the tapped moment |
| `/settings` | `SettingsComponent` | Playback speed, auto-advance setting and the site name |
| `**` | — | Redirects to `/feed` |

All routes are lazy (`loadComponent`). `/folders/:folderId/view/:momentId` is declared before `/folders/:folderId`. Back buttons use `Location.back()`. The folder search lives in the `/folders` query params (`q`, `scope`; written with `replaceUrl`), so Back from a result restores it; tabs and swipes open plain `/folders`.

## Backend API

Requests go through the Angular dev-server proxy (`proxy.conf.json`) to TTMomentViewer.BE at `http://localhost:5278`. See `TTMomentViewer.BE/CLAUDE.md` for the full API reference.

| Method | Route | Used by |
|---|---|---|
| GET | `/api/folders?page=&pageSize=&q=` | FolderGrid (`pageSize = 30`; `q` only when searching) |
| GET | `/api/folders/{folderId}` | MomentGrid (header title; skipped when its snapshot holds the folder) |
| GET | `/api/folders/{folderId}/moments?page=&pageSize=` | MomentGrid (`pageSize = 30`), FolderViewer (`pageSize = 10`) |
| GET | `/api/folders/{folderId}/thumbnail` | FolderGrid (as `<img src>`) |
| GET | `/api/moments?q=&page=&pageSize=` | FolderGrid moment search (`pageSize = 30`) |
| GET | `/api/moments/{momentId}` | FolderViewer (reads `index` to pick the start page) |
| GET | `/api/moments/{momentId}/stream` | MomentCard (as `<video src>`) |
| GET | `/api/moments/{momentId}/thumbnail` | MomentGrid, FolderGrid moment results (as `<img src>`) |
| GET | `/api/feed?seed=&page=&pageSize=` | FeedService (`pageSize = 10`) |

Thumbnail and stream URLs are built by the services and bound directly into the template; they are never fetched through `HttpClient`.

## Feed Mechanics

Shared by both viewers through `MomentFeedComponent`:

- Scroll container with `overflow-y: scroll` and `scroll-snap-type: y mandatory`; each card is `height: 100dvh` with `scroll-snap-align: start` and `scroll-snap-stop: always`.
- The active card is detected by an `IntersectionObserver` rooted on the scroller with `threshold: 0.6`.
- Every loaded card stays in the DOM, but only the active card and its neighbours (±1) get a `src` — that is the preload. Others have the attribute removed to save memory and traffic.
- `reachEnd` / `reachStart` fire when the active index comes within `loadThreshold = 3` of either end, so the wrapper can load the next or previous page.
- When a page is prepended, `syncPosition()` anchors on the previously first moment id and shifts `scrollTop` by the number of inserted cards, keeping the visible card in place.
- `startIndex` positions the feed on first render only (`positioned` flag).

**Global feed** (`FeedService`, `providedIn: 'root'`): generates a random 32-bit `seed`, appends `/api/feed` pages into a signal array, and keeps that array and the active index across tab switches — scrolling back up replays exactly the same moments. When the pages for a seed run out, the seed is incremented and paging restarts at page 1, so the feed is endless. A page reload resets everything and picks a new seed.

**Folder feed** (`FolderViewerComponent`): strictly sequential, no shuffle and no wraparound. It reads `MomentDto.index`, loads page `floor(index / 10) + 1`, positions on the card, then extends in both directions by tracking `firstPage` / `lastPage` / `totalPages`.

## Folder Search

`FolderGridComponent` (`/folders`):

- **Header** — title and a pill search input in one row (`type="search"`, `enterkeyhint="search"`, `autocomplete="off"`, `data-no-tab-swipe`, 16 px font against iOS zoom), × clear button that keeps the input focus. While a query is committed a second row shows the segmented **Folders N | Moments N** switch (`totalCount` of each list, hidden until known).
- **Input** — every change goes to a component-local `Subject` → `debounceTime(searchDebounce = 300)` → `applyQuery(trimmed)`. Enter commits at once and blurs, × clears at once; an unchanged trimmed query is ignored.
- **State** — `searchText` (input), `query` (committed), `pinnedScope` (scope tap or URL `scope`), `folderList` / `momentList` (`PagedList<T>`: `items`, `totalCount`, `nextPage`, `loading`, `failed`, `completed`). `autoScope` is a `linkedSignal` on the folder `totalCount`: `folders` when it is > 0, else `moments`, previous value while unknown. `scope` = `pinnedScope ?? autoScope`, always `folders` for an empty query. `scopeResolved` hides results until the folder count is known when no scope is pinned, so a default-scope switch never flashes the other list.
- **Paging** — `loadNextPage(scope)` → `loadPage` is the only loader; each in-flight request is kept per scope in `requests`. `resetPaging()` cancels them and empties both lists; it runs on every query change, so responses of an outdated query never land. A non-empty query loads page 1 of both scopes at once (counts); infinite scroll then pages the active scope only. An empty query pages plain `/api/folders` and never calls the moment search. A scope switch keeps both lists and counts, scrolls to the top and re-checks the sentinel.
- **URL** — an effect mirrors `query` / `scope` into `?q=` and `?scope=moments` (`folders` is the default and omitted) via `router.navigate([], { replaceUrl: true })`; skipped when the URL already matches or another navigation is in flight. The initial state comes from the grid snapshot whose `query` equals the URL `q` (lists, `pinnedScope`, scroll offset, no refetch; see Grid State), else from `route.snapshot.queryParamMap` with a URL `scope` pinning the scope, so Back from a result restores text, scope and results with no extra navigation. A later `queryParamMap` emission with a different `q` (tapping the Folders tab → `/folders`) is adopted.
- **Results** — folder cells as before; moment cells = MomentGrid cell plus the folder name as a muted second line, linking to `/folders/:folderId/view/:momentId`. The matched substring is highlighted (`mark.cell-match`, case-insensitive). Empty result → "Nothing found".

## Grid State

`GridStateService` (`providedIn: 'root'`) keeps grid snapshots and the last viewed moment per folder. Session memory only, no `localStorage`; a reload resets it, same as the feed.

- **Snapshots** — `save(key, state)` stores `{ state, scrollY }`; `get<T>(key)`, `delete(key)`. Insertion-ordered `Map`, a re-save moves the key to the end, capped at `maxSnapshots = 20` (oldest dropped). Keys: `folders` (plain folder grid), `folder-search` (latest search only, applied only when its `query` equals the URL `q`, so the plain snapshot survives a search session), `moments:{folderId}`.
- **Scroll capture** — `scrollY` is the window offset when the navigation away began, never read in `ngOnDestroy`: the router detaches the old view's DOM before calling it, so the offset is already clamped. An imperative `NavigationStart` reads `window.scrollY`. A `popstate` (Back, incl. `Location.back()`) takes the last offset seen by a passive `scroll` listener: the router handles popstate in a `setTimeout`, after the browser (`history.scrollRestoration` stays `auto`) may have scrolled to the target entry's offset.
- **Save** — `ngOnDestroy` of both grids. Lists are stored with `loading: false`; in-flight requests are cancelled and `nextPage` advances only on success, so a restored grid never re-requests a loaded page. A grid that is `failed` / `missing` or lacks its first page(s) (folder count, plus moment count when searching) deletes its snapshot instead.
- **Restore** — in field initializers, before the URL effect and the first load; the first-page load is skipped. `afterNextRender` → `window.scrollTo({ top: scrollY })` + sentinel re-check; cells have a fixed 9:16 ratio, so the height is final before images load. MomentGrid keeps the `FolderDto` in its snapshot and calls `getFolder()` only when it is missing.
- **Last viewed** — FolderViewer calls `setLastViewed(folderId, moment)` for the start moment (after `getMoment`) and on every `(activeIndexChange)`, resolving the index against the feed's own `moments` input (always in step with the rendered cards, even while a prepend is not rendered yet). A one-shot focus target for MomentGrid only:
  - read on creation (`getLastViewed`), acted on after the restore or a page render;
  - pages load one by one until the moment's `index` is covered; stops when the folder is `completed`, the id is not at that point, or a page fails;
  - the cell (`viewChildren('cell')`) gets `scrollIntoView({ block: 'center' })` only if it is not fully visible between the sticky header and the tab bar (`.page` `padding-bottom`), else the restored `scrollY` stays;
  - `grid-cell-recent` flashes an `--accent` outline on `.cell-thumb`, fading out over 1.5 s;
  - `clearLastViewed` once revealed or abandoned, so a later visit restores the user's own scroll with no jump or highlight. An unconsumed target (e.g. viewer opened from search results) is revealed the next time that folder's grid opens.

## Tab Swipes

`App` handles `touchstart` / `touchmove` / `touchend` / `touchcancel` on `.app-shell` and drives horizontal navigation across the three tabs:

- Direction locks after `lockThreshold = 12` px; a gesture with a larger vertical delta is dropped so the feed keeps scrolling. Once locked, `preventDefault()` stops the vertical scroller from following the drag.
- `.tab-view` (the wrapper around `router-outlet`) follows the finger via inline `translateX`. The tab bar sits outside it and stays put.
- Release commits when the offset passes `commitRatio = 0.28` of the width or the velocity passes `commitVelocity = 0.5` px/ms; otherwise the wrapper animates back. At the first and last tab the drag is damped by `edgeResistance = 0.25` and never commits.
- On commit the router navigates, then the wrapper is placed one screen away in the drag direction and animated to `0` (`slideDuration = 260` ms, Web Animations API), so the new page continues the same movement.
- `TabNavigationService` maps a URL to its tab (`/folders/*` counts as the folders tab) and returns the neighbouring tab path.
- Elements marked `data-no-tab-swipe` swallow the gesture — the card scrubber and the folder search input, so scrubbing or moving the caret never changes the tab.

## Player Behavior

`MomentCardComponent`:

- `<video>` is `muted`, `playsinline`, `preload="auto"` and `loop` unless auto-advance is on; playback is driven by an effect calling `play()` on the active card rather than by the `autoplay` attribute, so preloaded neighbours stay paused.
- **Sound** — `PlaybackService.soundEnabled` is a global signal. While it is `false`, a "Tap for sound" badge is shown on the active card and the first tap only enables sound. Every later tap toggles pause. The speaker button in the top-right corner toggles sound at any time.
- **Fullscreen** — a button under the speaker button calls `FullscreenService.toggle()`: it puts `document.documentElement` into the Fullscreen API and then locks `screen.orientation` to `landscape`, so a horizontal video fills the whole phone screen sideways. The whole shell goes fullscreen rather than the `<video>`, so the feed keeps scrolling and snapping while it is on. While it is on every other control is dropped from the DOM — the tab bar, the speaker button, the sound hint and `.card-bottom` (time, scrubber, name, folder link) — leaving only the fullscreen button itself, and `.app-shell` loses its `--feed-max-width` cap (`.app-shell-fullscreen`) so the video spans the landscape screen. Exiting (the button, the back gesture, `Esc`) unlocks the orientation; a `fullscreenchange` listener keeps the `active` signal in sync. Where element fullscreen is unavailable (iOS Safari) the card falls back to the native player through `webkitEnterFullscreen()`.
- **Pause** — a pause icon flashes in the center for 700 ms via a CSS animation.
- **Surface gestures** — the full-card `.card-surface` button handles `pointerdown` / `pointermove` / `pointerup` / `pointercancel` / `pointerleave` for the primary pointer, left button, active card only. `(click)` runs the tap logic only for keyboard activation (`detail === 0`), so a pointer tap is never handled twice. No `preventDefault` on moves: moving beyond `moveTolerance = 10` px before the long press fires cancels the gesture, so feed scrolls and tab swipes (lock at 12 px) work as before. `touch-action: manipulation` (no double-tap zoom), `user-select` and `-webkit-touch-callout` off on the surface and `<video>`, `contextmenu` prevented.
- **Tap / double tap** — a tap is a release within `longPressDelay = 400` ms and `moveTolerance`. It waits `doubleTapWindow = 250` ms (release to next press; a press inside the window holds it open), then runs the sound / pause logic above. A second tap in the window cancels it and seeks `seekStep = 5` s back on the left half or forward on the right half, clamped to `0 … duration`, skipped while `duration` is unknown; pause and sound stay untouched, `currentTime` / `progress` update at once. Each further tap in the window seeks again and grows the shown total (`−10 s`, `+15 s`); switching sides restarts it. Feedback: a double-chevron bubble on that side, re-created per tap, fades out over `seekFeedbackDuration = 600` ms. A press that turns into a long press, moves or is cancelled runs a pending single tap at once.
- **Long press** — holding `longPressDelay` without moving sets the `boosted` signal: the speed effect sets `playbackRate` to `boostRate = 2`, a "2×" pill shows at the top center, a paused video starts. Release, `pointercancel` (e.g. the browser starting a scroll), the mouse leaving the surface or dropping its left button restore the Settings speed; that release is not a tap. `PlaybackService.playbackRate` is never written, so a speed change during a hold applies on release.
- **Progress bar** — thin track above the name overlay, updated on `timeupdate`. Scrubbing uses pointer events with pointer capture; playback pauses on `pointerdown` and resumes on release if it was playing.
- **Speed** — `PlaybackService.playbackRate` is a global signal in `0.5 … 2.5` (step `0.1`, default `1`), set on the settings page and persisted in `localStorage` under `ttmomentviewer.playbackRate`. Cards write it to both `defaultPlaybackRate` and `playbackRate` (the latter stays at `boostRate` during a long press), so the `load()` after a `src` swap keeps the chosen speed.
- **Auto-advance** — `PlaybackService.autoAdvance` is a global signal (default `false`, persisted in `localStorage` under `ttmomentviewer.autoAdvance`), set on the settings page. While it is `false` the video loops. While it is `true` `loop` is removed and the `ended` event of the active card bubbles to `MomentFeedComponent`, which smooth-scrolls to the next card; on the very last loaded card it replays the current one instead.
- **Folder link** — the folder name under the card is a `routerLink` to `/folders/{folderId}`, so a moment in the feed leads straight to its folder grid. `.card-bottom` is `pointer-events: none`, the link re-enables it for itself.
- **Active card change** — the previous card is paused, reset to `currentTime = 0` and drops its gesture state (timers, boost, seek feedback); the new one starts. `ngOnDestroy` clears the gesture timers too.
- A `error` event on a card with a real `src` shows an inline message; the rest of the feed keeps working.

## Layout and Theme

- Dark theme only. All colors, the tab bar height, the feed max width, and the safe-area insets are CSS custom properties on `:root` in `styles.scss` (groundwork for a future switcher, which is out of scope).
- Shared classes live in `styles.scss`: `.page`, `.page-header`, `.page-title`, `.page-message`, `.page-error`, `.grid`, `.grid-cell`, `.cell-thumb`, `.cell-image`, `.cell-placeholder`, `.cell-badge`, `.cell-title`, `.grid-sentinel`, `.list-status`, `.spinner`, `.ellipsis`, `.icon-button`, `.link-button`. Component stylesheets only add what is specific to that component.
- Base width 360–430 px, layout driven by `100dvh`; the shell is capped at `--feed-max-width` and centered so desktop stays usable.
- The tab bar is fixed, uses `backdrop-filter`, and respects `env(safe-area-inset-bottom)`; it stays visible on the viewer screens over the video.
- Grids are `repeat(auto-fill, minmax(150px, 1fr))` with 9:16 cells, `loading="lazy"` images, and a placeholder swap on the `error` event.

## Key Conventions

- **Standalone components only** — no NgModules
- **Signal-based state** — `signal`, `computed`, `effect`, `input()`, `output()`, `viewChild()`; no NgRx and no BehaviorSubjects
- **`inject()` over constructor parameters** in components and services
- **No comments in code** — keep source files clean
- **English only in code** — all UI strings are inline English; there is no i18n layer
- **No tests** — `skipTests: true` in `angular.json`, no `test` script in `package.json`
- **Tuning constants as `static readonly` class fields** (`pageSize`, `prefetchMargin`, `activationRatio`, `loadThreshold`, `indicatorDuration`) — private, except `FeedService.pageSize`
- **Infinite scroll** — an `IntersectionObserver` on a trailing sentinel with a 400 px `rootMargin`, plus an `afterNextRender` re-check so short pages keep filling the viewport
- **Back navigation** — `Location.back()`, never an absolute `routerLink`
- **Route params read from `route.snapshot`** — viewers and grids are re-created on navigation
- **API proxy** — `/api/*` proxied to TTMomentViewer.BE via `proxy.conf.json`
- **Prettier** — `.prettierrc` at the root (`printWidth: 100`, `singleQuote: true`, `angular` parser for `.html`)
- **Inline SVG icons** — no icon font or icon package
- **Gestures** — raw touch and pointer events, CSS keyframes and the Web Animations API; no gesture library, no `@angular/animations`

## Build & Run

```bash
npm install
npm start          # ng serve --host 0.0.0.0 --proxy-config proxy.conf.json → http://localhost:4200
npm run build
```

Requires TTMomentViewer.BE running on port 5278.

## Package Dependencies

- `@angular/*` 21.2.x
- `rxjs` ~7.8.0
- `zone.js` ^0.16.2
- `typescript` ~5.9.2
- `prettier` ^3.8.1 (dev)

## Project References

```
TTMomentViewer.FE  ← HTTP →  TTMomentViewer.BE  (.NET 9, port 5278)
```
