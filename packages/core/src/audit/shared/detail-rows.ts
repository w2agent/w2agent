const MAX_DETAIL_CHARACTERS = 20_000;

/** Rows of a report, counted without end but kept up to a size: a site decides how many there are. */
export class DetailRows {
  count = 0;
  private readonly rows: string[] = [];
  private left = MAX_DETAIL_CHARACTERS;

  add(row: string): void {
    this.count++;
    if (this.left <= 0) return;
    this.rows.push(row.length > this.left ? `${row.slice(0, this.left)}…` : row);
    this.left -= row.length;
  }

  /** The same as `add` for each row that `other` got. */
  addAll(other: DetailRows): void {
    for (const row of other.rows) this.add(row);
    this.count += other.count - other.rows.length;
  }

  join(separator: string): string {
    const missing = this.count - this.rows.length;
    return [...this.rows, ...(missing > 0 ? [`and ${missing} more`] : [])].join(separator);
  }
}
