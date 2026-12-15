# PWA merchant onboarding: native parity audit

Scope: `apps/landing/pwa/views.jsx` and `apps/landing/pwa/styles.css`, measured against the native iOS app. The flow itself is wired in `app.jsx` and `onboarding.jsx`, which belong to other owners. This document is the visual and motion contract for those files and a record of the remaining gaps.

## Native references

| Web | Native source | Values carried over |
| --- | --- | --- |
| `Welcome` (merchant mode) | `Features/Onboarding/OnboardingV2.swift` `WelcomeView`, `SocialButton`, `StrongLink` | Newsreader italic wordmark 34; H1 Inter 34/38 600 −0.05em; subtitle 15/22; header top 375/844 of the viewport; shader band min(482, vh·482/844) with the 65/482 → (65+422·.7956)/482 fade; Google role colours (#FFF/#D6D6D6, pressed #E7E7E7/#BDBDBD, loading #F5F5F5; dark #F2F2F2); "Conectando…" with an 18 px ring; other options disabled while connecting; correo becomes primary when Google is unavailable |
| `OnboardingNav` | `Design/Components.swift` `OnboardingNav` | 64 px row, 44 px round back or spacer, 4 px r4 segments with a gap of 6, "Paso n de m" |
| `Field` | `PillField` | 13/16 label, 56 px r28 `#F7F7F7`/`#1C1C1E`, padding 20, 1.5 px inset error ring with no layout shift, 13/16 error text |
| `InlineNote` | `OnboardingV2.swift` `InlineNote` | r18, padding 16, gap 10, 19 px glyph; an error splits into a bold first sentence and a muted rest; `#FDECEA`/`#3A1A17` |
| `Checkbox` | `Components.swift` `Checkbox`, `ConsentButtonStyle` | 22 px r5 box, 1.5 px ink stroke, pressed `#E7E7E7`, checked ink with a check mark; the whole row is the target |
| `ActivationBanner` | `OnboardingFlow.swift` `ReviewAccountView` (Paper FR1) | Pey mark 40×18, "Puede tardar hasta 5 días hábiles." 14/20 500, "Pey registra tu cuenta con Banxico." 13/19 `#737373`, r20 p16 |
| `SecureLine` | `BankAccountView` footer | lock 17 + "Integración segura con" 12/16 + Pey mark 44×20 |
| `StoreCard` | `Features/Main/WooCommerceViews.swift` `providerCard` | r24, min-h 88, padding 20, tint .16 → #141414 gradient, 1 px tint .35 border, 32 px arrow disc with tint .2 |
| `ImportStatus` | `Features/Main/ShopifyViews.swift` "Trayendo tu catálogo" | titleXL, location line, a 64 px tabular count with no progress bar, the slow-import copy in pending ink |
| `HeroGlyph` | `HeroSquare(circle: true)` | 76 px surface disc, 34 px glyph |
| `.onboarding-actions` | `View.bottomCTA` | 12 px top, 16 px plus safe-area bottom, page background, gap 16 |
| `.onboarding-content h1` | `TypeToken.titleXL` | 34/40 500 −0.05em |
| `Dithering` (`intensity`) | `Design/CoBoDitheringBackdrop.swift` | The existing Paper simplex/4×4 WebGL2 shader (`assets/website-motion.js`), ≤30 fps, a still frame with reduced motion, a hidden tab or an off-screen canvas. Intensity .35 (online store), .5 (Shopify), .75 (review, 360 px band) |

## Motion

| Native | Web |
| --- | --- |
| `NavigationStack` push/pop between steps | `stepTransition(update, 'forward' \| 'back')` uses the View Transitions API: the new page slides in from 100% while the old one moves −30% and dims, over 350 ms `cubic-bezier(.32,.72,0,1)`; pop reverses with the old page on top. Without the API, the keyed `.onboarding-step` plays a 40% slide and fade (or a −30% slide for `.is-back`). |
| Route change `.transition(.opacity)` | `.route-fade`, a 250 ms opacity fade |
| `ControlMotion.fill` 120 ms, press scale .98 | Already in the shared `.primary`/`.secondary` rules |
| `ControlMotion.swap` 150 ms label ↔ loading verb | `.loading-label` fade |
| `RingSpinner` 0.9 s turn | `.spinner` |
| Reduce Motion | Opacity only: a 150 ms fade for steps and notes; the shader draws a still frame; the spinner slows to 1.8 s |

## Contract for `onboarding.jsx`

```jsx
<Welcome google={fn} email={fn} store={fn} demo={fn} googleState="loading|idle|connecting|unavailable" error="…"/>
<Welcome demo={fn} account={fn}/>   // the public trial welcome, unchanged

<div className="merchant-onboarding route-fade">
  <OnboardingStep id={step} back={wentBack} art="review|store|true">
    <OnboardingNav back={fn?} step={1} steps={2}/>
    <div className="onboarding-content"><h1>…</h1><p className="lede">…</p>…</div>
    <div className="onboarding-actions">…<button className="primary">…</button><button className="strong-link">…</button></div>
  </OnboardingStep>
</div>
```

Merchant props on existing screens:
- `Catalog merchant ownerId note`: quick-access favourites are stored per identity under `cobo.pwa.quick.merchant.<ownerId>`.
- `Keypad merchant business maxCents`: uses the server-provided cap; with no cap there is no local limit, and the server stays authoritative.
- `Sales merchant`: shows "Historial de ventas" without the browser-only note.

## Truthfulness rules the components enforce

- `ImportStatus` shows a number only when the server returned a count. It never shows a bar or a percentage.
- `ActivationBanner` states an upper bound ("hasta 5 días hábiles"). It is not a countdown or a progress indicator.
- `Welcome` "Probar la tienda de Erick" keeps its real-money note: "Cobros reales con Pey de hasta $30 MXN".

## Verification (2026-12-15)

- `node scripts/prepare-pwa.mjs` bundles successfully, and `node --test tests/mobile-pwa.test.mjs` passes (7/7).
- A scratch harness rendered the merchant welcome (idle, connecting with an error, Google unavailable), the legacy welcome, and the profile, Pey key, Shopify, import and pending steps in headless Chrome with SwiftShader WebGL. Captures covered 390×844 dark, 390×844 light and 320×568 at both shades. The shader renders on the welcome and onboarding bands, and nothing overflows at 320 px.

## Remaining gaps

1. Tilt parallax (`respondsToTilt`) is not ported. iOS Safari needs a motion-permission prompt for it, which is not worth it for decoration.
2. Push/pop parity depends on the View Transitions API (Safari 18+, Chrome 111+). Older browsers get the single-page slide.
3. Haptics have no web equivalent. `navigator.vibrate` does not exist on iOS.
4. Swipe-back (`guardedBack`) is not emulated. Browser back and the "Atrás" button are the paths back.
5. Resolved for short viewports. Below 620 px of height (320×568, landscape phones) the step scrolls as one column: the nav stays sticky (56 px), and the actions follow the content, bottom-aligned when the content is short, instead of staying pinned. The pinned stack used to take about 260 px of a 568 px screen. All disclosure copy and 44 px+ targets are unchanged. Verified on the Pey step (scroll height 813 / view 481, everything reachable) and the pending step (CTA at the bottom). From 621 px of height up, the pinned layout is unchanged.
6. The full browser review of the integrated flow (real routes, Google redirect, BFF errors) waits for `app.jsx` and `onboarding.jsx` integration.

## Integrated audit (onboarding.jsx at merchant-web-flow 7f62cbf, 2026-12-15)

Method: the real `app.jsx`, `onboarding.jsx` and `merchant-state.mjs` were bundled with `merchant-api.mjs` replaced by a fixture, the same substitution as `tests/merchant-browser.test.mjs`. Playwright drove Chrome with SwiftShader WebGL. All states are fixture states, not verified backend behaviour. A scripted walkthrough of the UI owner's fixture preview (:4191) covered welcome → correo → login → profile → skip → blank Caja → Ajustes at 390×844 light and 320×568 dark. It made no API requests beyond static assets.

Screens covered: 390×844 and 320×568, each in light and dark with reduced motion, plus 390×844 light with full motion. The screens are welcome, welcome with a Google error, email login, email signup, profile, the Pey step, Shopify blank, Shopify after authorize, import waiting, import ready, blank Caja, Caja with products, Ajustes (own Pey key), Cobro rápido, Ventas, the legacy demo Caja (regression), store skip → Caja → Ajustes, and welcome → correo (transition path).

Fixed in views.jsx/styles.css (`f800e69` and the following commit): step forms had no spacing; body copy was full-ink 16 px; step errors used the full-bleed `.error` banner; links showed in browser blue; the "Continuar en Shopify" anchor was underlined; the actions caption was left-aligned; the import count was 16 px; the Caja activation banner was flush to the screen edge and oversized; the blank-Caja links sat under the tab bar; the light-mode shader band sat behind form labels; hash routes captured stale View Transition snapshots (`hashStep` fixes this); and back-to-back transitions threw "Transition was skipped". Styles for the `bank-entity` and `bank-review` hooks are added ahead of the CLABE form.

Flow issues for the onboarding.jsx owner (not changed here):
1. Pass `art` only on the Pey/review and store/import steps. Native email, login and profile screens have no shader.
2. Pey step hierarchy is inverted: native's primary is the setup action, with "Lo haré después" as a text link. This is superseded by the CLABE form in progress.
3. Use `OnboardingNav step/steps` for progress and `hashStep(path, 'back')` for back actions. `go()` currently always animates forward, and `saveStep()` + `go()` start two transitions.
4. Blank Caja shows both "Aún no hay productos en esta vista." and "Tu caja está en blanco…". With zero products, show only one empty state.
5. Cobro rápido and Ventas show the header title "Caja" with a back arrow. Native treats them as root tabs, titled "Cobro rápido" and "Ventas", with no back arrow.
6. The Shopify status line shows the raw English state ("connecting", "connected"). Map it to Spanish. "Revisar estado" appears before any connection attempt.
7. Profile: "Sesión iniciada como … · Cambiar cuenta" should be one centred `.account-line`, and the CTA belongs in `.onboarding-actions`.
8. Ajustes repeats "Ajustes" in the header and the h1.

## Loading-state audit (task_d2d5dc47a4d0)

Native conventions (`Design/States.swift`, `Components.swift`, `CoBoApp.swift` StartupSplashView, CajaView, VentasView, CatalogViews):
no skeletons and no percentages. A busy control keeps its idle fill and shows `RingSpinner` + verb (`LoadingLabel`). First loads show a centred ring + caption ("Cargando productos…"). The splash shows the wordmark + "Preparando tu tienda", and after 8 s "Está tomando un poco más de tiempo…". Background refresh keeps content and adds a small accent ring ("Actualizando catálogo"). Paging shows a 44 pt ring row.

Web primitives (46f124a): `LoadingState` (with a `splash` variant and the 8 s slow label), `RefreshIndicator`, `LoadingRow` and `BusyLabel`. `[aria-busy="true"]` styling keeps primary, secondary, google and text fills with an auto ring and never takes the disabled grey; `aria-disabled` without busy looks disabled. New props: Catalog/Sales `refreshing`, Sales null-report first load, Keypad `busy`, and Charge `refreshing` (explicit "Consultar estado" only; polls stay quiet). Reduced motion slows the ring (1.8 s) and keeps the verb. Status regions are `role=status aria-live=polite`.

Primitive evidence (harness, 390x844 and 320x568, light and dark, reduce and no-preference, 0 page errors): busy primary #111111 (light) and #F2F2F2 (dark) with the ring; secondary #F6F6F6 and #1C1C1E; google loading #F5F5F5; disabled stays #E7E7E7 grey. The slow label appears after the delay, and the splash label sits 40 px above the bottom safe area.

Baseline on flow fce169e, before integration (fixture :4191 harness, every API call delayed 3–5 s, 390x844 light reduce):
| Screen | Observed | Required |
|---|---|---|
| Session check | Frame h1 "Abriendo tu cuenta…" + "Consultando tu sesión." with no ring | `LoadingState splash` |
| Merchant snapshot | h1 "Preparando tu cuenta…", blank body, and Reintentar/Cambiar cuenta shown while still loading | `LoadingState`; actions only after an error |
| Caja catalog | plain "Consultando tus productos…" left-aligned under the Pey card and "Ajustes de mi cuenta" link | `LoadingState "Cargando productos…"`; card and link removed (user request); refresh keeps the grid |
| Ventas | `LoadingState "Consultando ventas…"` in layout | ok (46f124a) |
| Login busy | grey disabled "Conectando…" | aria-busy primary "Iniciando sesión…" / "Creando cuenta…" |
| Store and settings during slow load | content visible, no false state | ok |

The functional owner (dispatch ctx_d06727a0d2f5 / UI terminal) accepted the contract. They are removing the Caja activation card and settings link (settings stays on the avatar), keeping products, report and account state through refresh, and keeping the charge review visible while busy. A live re-audit of :4191 is still needed once their SHA lands.

### Integrated audit: flow 58a24b8 (primitives as 0d7927d), task_638a1a52d4ae

Live :4191 with `?bank=pending&slow=2000`, using in-memory fixture credentials. Combos: 390x844 light/reduce, 390x844 dark/motion, 320x568 light/motion and 320x568 dark/reduce. All four had 0 page errors and 0 non-asset network requests. The fixture's `createSale` throws, so no charge was created.

| Check | Result |
|---|---|
| Boot / reload | Splash with wordmark + "Preparando tu tienda", no step chrome |
| Login | aria-busy primary "Iniciando sesión…" keeps #111 / #F2F2F2 fill with ring; not grey |
| Profile / bank submit / product save | "Guardando…", "Enviando solicitud…", "Guardando…" busy with fill kept; consent and "Lo haré después" are dimmed while sending |
| Store | "Consultando Shopify…" LoadingState; no invented count |
| Caja first load | centred "Consultando tus productos…"; Pey card and "Ajustes de mi cuenta" link absent on every screen; settings on the avatar |
| Caja refresh (focus) | product grid and 2-item cart ($70) kept; "Actualizando catálogo" ring by "Hola, Ana" |
| Ventas | first load uses LoadingState; switching Día to Semana keeps $0.00 with "Actualizando ventas" ring |
| Charge | Cobrar stays disabled with the not-ready guidance. Charge creation and polling are not exercised (fixture forbids payment creation) |
| Overflow | 0, except mid-slide frames of the forward step transition (motion on), which settle to 0 |

Corrections (design workspace, styles only): the session-recheck `RefreshIndicator` was a stray ring top-left that pushed the shell down by about 13 px. It now sits in the header's trailing slot and takes no layout. The cart guidance "Para cobrar, revisa la activación en Ajustes." broke into three block lines. It is now one muted caption line with an inline underlined ink link; the hit area grows to 43 px without moving the line. Slow copy verified with `slow=10000` at 320 dark: the splash reads "Preparando tu tienda" at 1 s and "Está tomando un poco más de tiempo…" at 9 s. Not verified: the charge/receipt poll, and :4190, which was not touched.
