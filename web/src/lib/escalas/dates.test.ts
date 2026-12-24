import { describe, expect, it } from "vitest";
import { isDate } from "./dates";

describe("isDate", () => {
  it.each(["2027-01-31", "2028-02-29", "2000-02-29", "2027-04-30", "2099-12-31"])("aceita a data real %s", value => {
    expect(isDate(value)).toBe(true);
  });

  it.each(["2027-02-29", "2027-04-31", "2027-13-01", "2027-00-10", "2027-01-00", "2027-01-32", "1899-12-31", "2027-1-01", ""])("recusa %s", value => {
    expect(isDate(value)).toBe(false);
  });
});
