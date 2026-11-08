import { describe, expect, test } from "bun:test";
import { createPermissionNotifier } from "./permissionNotify";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("permission notifier", () => {
  test("auto-accepted permission sends nothing", async () => {
    const sent: string[] = [];
    const n = createPermissionNotifier((id) => sent.push(id), 30);
    n.asked("p1");
    n.replied("p1");
    await wait(60);
    expect(sent).toEqual([]);
  });
  test("unanswered permission sends exactly once", async () => {
    const sent: string[] = [];
    const n = createPermissionNotifier((id) => sent.push(id), 30);
    n.asked("p1");
    await wait(60);
    expect(sent).toEqual(["p1"]);
  });
  test("duplicate events for same id send once", async () => {
    const sent: string[] = [];
    const n = createPermissionNotifier((id) => sent.push(id), 30);
    expect(n.asked("p1")).toBe(true);
    expect(n.asked("p1")).toBe(false);
    await wait(60);
    expect(n.asked("p1")).toBe(false);
    expect(sent).toEqual(["p1"]);
  });
});
