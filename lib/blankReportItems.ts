export function blankReportItemIds(
  items: { id: number }[],
  results: Record<number, string | undefined>
) {
  return items.filter((item) => !(results[item.id] ?? "").trim()).map((item) => item.id);
}
