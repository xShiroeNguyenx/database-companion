import { describe, expect, it } from "vitest";
import { EMPTY_VIEW, fitView, parseViews, putView, viewKey, withoutProfile, type TableView } from "./tableView";

const view: TableView = {
  where: "a = 1",
  orderBy: "",
  sorts: [{ column: "a", dir: "desc" }],
  colFilters: { b: "x" },
  hidden: ["c"],
};
const key = (p: string, name: string) => viewKey(p, { namespace: { database: "d" }, name });

describe("table views", () => {
  it("survives storage", () => {
    const all = putView({}, key("p", "t"), view, 5);
    expect(parseViews(JSON.stringify(all))).toEqual({ [key("p", "t")]: { ...view, at: 5 } });
  });
  it("ignores damaged storage", () => {
    expect(parseViews(null)).toEqual({});
    expect(parseViews("{oops")).toEqual({});
    expect(parseViews("[1]")).toEqual({});
    expect(parseViews('{"k":{"where":5,"sorts":[{"column":"a","dir":"up"},null],"colFilters":{"a":1},"hidden":"x"},"j":3}')).toEqual({
      k: { ...EMPTY_VIEW, at: 0 },
    });
  });
  it("forgets empty views and the oldest ones", () => {
    let all = putView({}, "a", view, 1, 2);
    all = putView(all, "b", view, 2, 2);
    all = putView(all, "c", view, 3, 2);
    expect(Object.keys(all).sort()).toEqual(["b", "c"]);
    expect(Object.keys(putView(all, "b", { ...EMPTY_VIEW, where: "  " }, 4, 2))).toEqual(["c"]);
  });
  it("drops a deleted connection only", () => {
    const all = putView(putView({}, key("p1", "t"), view, 1), key("p10", "t"), view, 2);
    expect(Object.keys(withoutProfile(all, "p1"))).toEqual([key("p10", "t")]);
  });
  it("leaves out columns that are gone", () => {
    expect(fitView(view, ["b"])).toEqual({ ...view, sorts: [], hidden: [] });
  });
});
