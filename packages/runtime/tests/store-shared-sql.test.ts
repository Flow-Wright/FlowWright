import { describe, expect, it } from "vitest";
import { PG_SQL, SQL, toDollar } from "../src/store-shared/sql.js";

describe("toDollar", () => {
  it("numbers placeholders sequentially", () => {
    expect(toDollar("SELECT * FROM t WHERE a = ? AND b = ? LIMIT ?")).toBe("SELECT * FROM t WHERE a = $1 AND b = $2 LIMIT $3");
  });

  it("leaves a statement without placeholders untouched", () => {
    expect(toDollar("SELECT 1")).toBe("SELECT 1");
  });

  it("preserves ? inside single-quoted literals", () => {
    expect(toDollar("SELECT * FROM t WHERE a = '?' AND b = ?")).toBe("SELECT * FROM t WHERE a = '?' AND b = $1");
    expect(toDollar("UPDATE t SET s = 'it''s a ?' WHERE id = ?")).toBe("UPDATE t SET s = 'it''s a ?' WHERE id = $1");
  });

  it("round-trips every SQL constant sanely", () => {
    for (const [key, sql] of Object.entries(SQL) as [keyof typeof SQL, string][]) {
      const translated = toDollar(sql);
      expect(PG_SQL[key]).toBe(translated);
      // every ? outside quotes became a $n, and numbering is 1..N with no gaps
      const placeholders = [...translated.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
      expect(placeholders).toEqual(placeholders.map((_, i) => i + 1));
      // stripping the numbers restores the original placeholder shape
      expect(translated.replace(/\$\d+/g, "?")).toBe(sql);
    }
  });
});
