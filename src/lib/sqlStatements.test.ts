import { describe, expect, it } from "vitest";
import { pickStatement, runnableStatementAt, segments, statementAt } from "./sqlStatements";

const at = (doc: string, marker = "|") => ({ doc: doc.replace(marker, ""), pos: doc.indexOf(marker) });

describe("statementAt", () => {
  it("finds the statement under the cursor", () => {
    const { doc, pos } = at("SELECT 1;\nSELECT |2;\nSELECT 3;");
    expect(statementAt(doc, pos, "mysql")).toBe("SELECT 2");
  });

  it("uses the statement just finished on the same line", () => {
    const { doc, pos } = at("SELECT 1;\nSELECT 2;  |\nSELECT 3;");
    expect(statementAt(doc, pos, "mysql")).toBe("SELECT 2");
    // A blank line between statements belongs to neither.
    const blank = at("SELECT 1;\n|\nSELECT 3;");
    expect(statementAt(blank.doc, blank.pos, "mysql")).toBe("");
    // At the start of the next statement's line → that statement.
    const next = at("SELECT 1;\n|SELECT 3;");
    expect(statementAt(next.doc, next.pos, "mysql")).toBe("SELECT 3");
    // Cursor after the last terminator at the end of the document.
    const end = at("SELECT 1; |");
    expect(statementAt(end.doc, end.pos, "mysql")).toBe("SELECT 1");
  });

  it("ignores terminators inside strings, identifiers and comments", () => {
    const { doc, pos } = at("SELECT 'a;b', `c;d` -- e;f\n FROM t WHERE |x = 1; SELECT 2");
    expect(statementAt(doc, pos, "mysql")).toBe("SELECT 'a;b', `c;d` -- e;f\n FROM t WHERE x = 1");
  });

  it("keeps PostgreSQL dollar-quoted bodies whole", () => {
    const { doc, pos } = at("CREATE FUNCTION f() RETURNS int AS $$ BEGIN |RETURN 1; END $$ LANGUAGE plpgsql; SELECT 1");
    expect(statementAt(doc, pos, "postgres")).toBe(
      "CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END $$ LANGUAGE plpgsql",
    );
  });
});

describe("DELIMITER", () => {
  const script = "SELECT 1;\nDELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END$$\nDELIMITER ;\nSELECT 3;";

  it("switches the terminator and drops the command lines", () => {
    const texts = segments(script, "mysql")
      .map((s) => script.slice(s.start, s.end).trim())
      .filter(Boolean);
    expect(texts).toEqual(["SELECT 1", "CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END", "SELECT 3"]);
  });

  it("re-wraps a custom-delimiter statement so the backend keeps it whole", () => {
    const pos = script.indexOf("SELECT 2");
    expect(runnableStatementAt(script, pos, "mysql")).toBe(
      "DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END\n$$\nDELIMITER ;",
    );
    expect(runnableStatementAt(script, script.indexOf("SELECT 3"), "mysql")).toBe("SELECT 3");
  });

  it("is only a command at the start of a line, and only for MySQL", () => {
    const doc = "SELECT 1 AS delimiter; SELECT 2";
    expect(statementAt(doc, 3, "mysql")).toBe("SELECT 1 AS delimiter");
    const pg = "DELIMITER //\nSELECT 1;";
    expect(statementAt(pg, pg.length - 3, "postgres")).toBe(pg.slice(0, -1));
  });

  it("treats $$ as a dollar quote on PostgreSQL, not a delimiter", () => {
    const pg = "DELIMITER $$\nSELECT 1;";
    expect(statementAt(pg, pg.length - 3, "postgres")).toBe(pg);
  });
});

describe("pickStatement", () => {
  it("prefers a selection that reads like a statement", () => {
    expect(pickStatement("SELECT 1; SELECT 2", 0, " select 9; ")).toBe("select 9");
    expect(pickStatement("SELECT 1; SELECT 2", 12, "Y")).toBe("SELECT 2");
  });
});
