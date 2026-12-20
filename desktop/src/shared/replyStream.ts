/** Break the last prose run into ink, the previous word and the newest words.
 * Use the parsed text so emphasis, headings and links keep their normal formatting. */
export function inkRuns(value: string, fresh: number): string[] {
  if (!fresh || !value.trim()) return [value];
  const at = Math.max(0, value.trimEnd().length - Math.min(28, fresh));
  let start = at;
  while (start && /\S/.test(value[start - 1])) start--;
  let previous = start;
  while (previous && /\s/.test(value[previous - 1])) previous--;
  while (previous && /\S/.test(value[previous - 1])) previous--;
  return [value.slice(0, previous), value.slice(previous, start), value.slice(start)];
}
