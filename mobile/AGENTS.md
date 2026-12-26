# Botkins mobile, Watch and relay

Apply the [repository guide](../AGENTS.md). Before changing a feature, read its section in [DEVELOPMENT.md](DEVELOPMENT.md). Use the [layout](DEVELOPMENT.md#layout) to find the code. Keep feature details and demo recipes in that reference.

## Parity with the computer

- Ship each desktop control or setting with the same choices, labels and behavior on the phone. Coordinate changes that start on the phone with desktop. Compare both apps before release.
- Only a documented platform limitation excuses a difference. Add the source link and exact sentence to [What the phone can't do](DEVELOPMENT.md#what-the-phone-cant-do). Show the value and where to change it. Missing implementation is not an exception.
- Before changing Link calls, read [the host rules](link-host/README.md). Update [the contract](docs/link-contract.md) first, then both ends, the demo and [CLI coverage](../desktop/desktop/terminal/coverage.mjs). Gate new behavior on the target computer's capabilities. Explain when it needs an update.
- For relay protocol changes, update the Worker, fake relay, `link-host/relay.mjs` and `src/link/relay.ts` together. Keep direct connections preferred and the relay unable to read content.

### Code shared with the computer

Edit shared logic in `../desktop/src/shared/`, not the phone's re-exports. Keep platform APIs in each app.

## State, access and consent

- Read through `@/state/hooks`. Keep only drafts locally. Use `attempt(api...)` from `@/state/link` and let sync update the store. `hydrated` permits display. Wait for `synced` before writes to the computer or widgets and before declaring data missing.
- Bind Settings calls to the selected computer via `SETTINGS_HOST_METHODS`. Clear external caches with `onComputerChange`. Use `keep.ts` for persisted phone preferences. A failed keychain read does not mean an empty store.
- Test `filterParts` for each new part a member could receive. Use `useGate()` for private screens. Recheck [device permissions](DEVELOPMENT.md#device-access) on the phone before acting. Only a direct, explicit tap may start a [headless screen grant](DEVELOPMENT.md#the-screens-level-on-a-headless-host).
- Clear secret fields after sending, dismissal or cancellation. Use `{ $credential: id }` for saved credentials. Never return credential values or put them in state, routes, logs, errors or notifications.
- A plugin that runs commands on the computer asks first. Show what runs before install, update or enable. Submit the reviewed `revision`. If it changed, show a fresh [preview](DEVELOPMENT.md#plugins).

## Screens and interaction

- Keep routes in `src/app/` and screens in `src/features/`. The app opens on Home (`/face`: the faces, or the Bots list by `homeScreen`), with five places in the menu and no tab bar. Use `openPlace` for a place and `goFaceHome` to return. Register sheets in `SHEETS` in `src/ui/onShow.ts`. Keep old routes and links opening their exact item.
- Call hooks unconditionally. Name component-facing stores `use...` for the React Compiler. Never disable hook rules.
- Use `@/ui`, `T` and `useTheme()` for scalable controls, text and colors. Color a bot's or channel's surface with `useFaceRoles` and set its names, titles and labels with `useFaceType`. Keep touch targets at least 44 points on Apple and 48 dp on Android, and label icon buttons. Use `HoldMenu` for long presses. Respond on press and show `Skeleton` or `LoadingGrid` if data takes time.
- Follow [design rule 10](DEVELOPMENT.md#design-rules) for faces. A face visible on Home makes small `calm` movements. Other lists stay still. Do not expand avatar motion without approval. Respect `useOnShow`, app activity and Reduce Motion.
- Lay out from the window, never a device name. Use `useFaceWindow` and `faceLayout`, and follow the [adaptive layout](../DESIGN.md#6-adaptive-layout). A fold or a turn never mounts a second chat or composer.
- For work tied to a view, check `useOnShow`, `useAppActive` and whether the row is in the viewport. Use the [energy checks](../ENERGY.md#check-a-change) to verify that hidden work stops, active replies keep streaming and typing stays responsive.
- **Row props.** Keep callbacks and unchanged items stable. Preserve native composer text and scroll position. For feed changes, run the [chat simulator checks](DEVELOPMENT.md#chat-composer-pickers-attachments-and-requests), including gestures after leaving and returning mid-touch.

## Checks and builds

Check installed types or versioned Expo docs before using an API. Use `npx expo install` for packages. Ask before adding native dependencies.

Run `npm run typecheck` after code changes and `node --import tsx --test tests/<name>.test.ts` for affected tests. Run relay tests in `relay/`. Only the lead session operates shared Metro and simulator instances. Verify real push delivery, [Live Activities](DEVELOPMENT.md#notifications-and-live-activities) and device speech on hardware. Record unavailable checks. Before an upload, run the release build in a simulator. Upload only on explicit request.
