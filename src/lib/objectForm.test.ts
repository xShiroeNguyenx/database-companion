import { describe, expect, it } from "vitest";
import {
  blankForm, formCreateSql, formProblems, parseForm, routineHeader, savePlan, textPlan,
} from "./objectForm";

const ns = { database: "shop" };

describe("reading", () => {
  it("takes the parameter list from the DDL, parentheses in quotes included", () => {
    expect(
      routineHeader(
        "CREATE DEFINER=`a`@`%` FUNCTION `f(x`(a decimal(5,2), b enum('x)','y') CHARSET utf8mb4) RETURNS varchar(9) CHARSET utf8mb4\n    DETERMINISTIC\nRETURN 1",
      ),
    ).toEqual({ params: "a decimal(5,2), b enum('x)','y') CHARSET utf8mb4", returns: "varchar(9) CHARSET utf8mb4", body: "RETURN 1" });
    expect(routineHeader("CREATE PROCEDURE `p`()\nSELECT 1")).toEqual({ params: "", returns: "", body: "SELECT 1" });
  });

  it("takes the body as it was written, after every characteristic", () => {
    const ddl = "CREATE PROCEDURE `p`(a INT)\n    NO SQL\n    SQL SECURITY INVOKER\n    COMMENT 'it''s\\n x'\nBEGIN\n  SELECT _latin1'a\tb';\nEND";
    expect(routineHeader(ddl)?.body).toBe("BEGIN\n  SELECT _latin1'a\tb';\nEND");
  });

  it("refuses to edit an object whose text the account may not see", () => {
    expect(parseForm("procedure", "p", ["a@%", null, "DEFINER", "NO", "CONTAINS SQL", ""], "")).toBeNull();
    expect(parseForm("view", "v", undefined, "")).toBeNull();
  });

  it("keeps the firing order of a trigger", () => {
    const f = parseForm("trigger", "t2", ["a@%", "SET @x = 1", "orders", "BEFORE", "INSERT", "t1", null], "")!;
    expect(formCreateSql(ns, f)).toContain("FOR EACH ROW FOLLOWS `t1`");
    const moved = savePlan(ns, { ...f, event: "UPDATE" }, f, true);
    expect(moved.statements[0]).not.toContain("FOLLOWS");
  });
});

describe("writing", () => {
  it("states every attribute", () => {
    const f = {
      ...blankForm("function"), name: "f", definer: "de@ploy@%", params: "a INT", deterministic: true,
      dataAccess: "NO SQL", comment: "it's", body: "RETURN a;",
    };
    expect(formCreateSql(ns, f)).toBe(
      "CREATE DEFINER=`de@ploy`@`%` FUNCTION `shop`.`f`(a INT)\nRETURNS INT\nDETERMINISTIC\nNO SQL\n" +
        "SQL SECURITY DEFINER\nCOMMENT 'it''s'\nRETURN a",
    );
  });

  it("writes event schedules from dates or expressions", () => {
    const e = {
      ...blankForm("event"), name: "e", starts: "2030-01-01 00:00:00", ends: "NOW() + INTERVAL 1 YEAR",
      every: "1:30", unit: "HOUR_MINUTE",
    };
    expect(formCreateSql(ns, e)).toContain(
      "EVERY '1:30' HOUR_MINUTE STARTS '2030-01-01 00:00:00' ENDS NOW() + INTERVAL 1 YEAR",
    );
    expect(formCreateSql(ns, { ...e, recurring: false, at: "2030-05-01 10:00" })).toContain("AT '2030-05-01 10:00'");
    expect(formProblems({ ...e, recurring: false })).toHaveLength(1);
  });

  it("never leaves the user without the object", () => {
    const old = { ...blankForm("procedure"), name: "p", body: "SELECT 1" };
    const f = { ...old, body: "SELECT 2" };
    const starts = (xs: string[]) => xs.map((s) => s.slice(0, 6));
    const my = savePlan(ns, f, old, false);
    expect(starts(my.statements)).toEqual(["DROP P", "CREATE"]);
    expect(my.restore).toContain("SELECT 1");
    const maria = savePlan(ns, f, old, true);
    expect(maria.restore).toBeNull();
    expect(maria.statements).toHaveLength(1);
    expect(maria.statements[0]).toMatch(/^CREATE OR REPLACE/);
    // Renamed: the new one has to exist before the old one goes.
    expect(starts(savePlan(ns, { ...f, name: "q" }, old, false).statements)).toEqual(["CREATE", "DROP P"]);
  });

  it("puts an object of an attached SQLite database back where it was", () => {
    const made = (ddl: string) => textPlan("sqlite", { database: "aux1" }, "view", "v", ddl, false)[2];
    expect(made("CREATE VIEW v AS SELECT 1.5")).toBe('CREATE VIEW "aux1".v AS SELECT 1.5');
    expect(made('CREATE VIEW "v w" AS SELECT 1')).toBe('CREATE VIEW "aux1"."v w" AS SELECT 1');
    expect(made("CREATE VIEW aux1.v AS SELECT 1")).toBe("CREATE VIEW aux1.v AS SELECT 1");
  });

  it("applies edited text on the other engines", () => {
    expect(textPlan("sqlite", {}, "trigger", "t", "CREATE TRIGGER t x;", false)).toEqual([
      "BEGIN",
      'DROP TRIGGER "t"',
      "CREATE TRIGGER t x",
      "COMMIT",
    ]);
    expect(textPlan("postgres", { schema: "s" }, "trigger", "t", "CREATE TRIGGER t x", false)).toEqual([
      "CREATE OR REPLACE TRIGGER t x",
    ]);
    expect(textPlan("postgres", { schema: "s" }, "view", "v", "CREATE VIEW", true)[0]).toBe('DROP VIEW "s"."v"');
  });
});
