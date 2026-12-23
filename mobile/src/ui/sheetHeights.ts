/**
 * Sheet heights on Android, as shares of the whole window. The sheet library leaves the status bar out only
 * once it has measured it, so a sheet that opens at full height first lay under the clock. Here the room
 * below the status bar is worked out before the sheet opens, and the library is told to add none of its own.
 */
export function sheetHeights(shares: number[], top: number, height: number) {
  const room = height > top ? (height - top) / height : 1;
  return { sheetAllowedDetents: shares.map((share) => share * room), sheetShouldOverflowTopInset: true };
}
