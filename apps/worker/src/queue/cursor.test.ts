import { expect, it } from "vitest";
import { openCursor, signCursor } from "./cursor";

const secret = "a secret only the Worker knows";
const scope = ["list", "team", "github.com/equipo/proyecto", null, "queued"];
const sortKey = '[1,1798761600,"ad29b600-b7d8-49f8-af14-cf184e03ed01"]';

it("opens a cursor in the scope that signed it", async () => {
  const cursor = await signCursor(secret, scope, sortKey);
  expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
  expect(await openCursor(secret, scope, cursor)).toBe(sortKey);
});

it("stays under 1024 characters with the longest ID", async () => {
  const cursor = await signCursor(
    secret,
    scope,
    JSON.stringify([1, 1_798_761_600, "a".repeat(128)]),
  );
  expect(cursor.length).toBeLessThanOrEqual(1024);
});

it("rejects a change in any character", async () => {
  const cursor = await signCursor(secret, scope, sortKey);
  const altered = Array.from(cursor, (character, index) => {
    const other = character === "A" ? "B" : "A";
    return cursor.slice(0, index) + other + cursor.slice(index + 1);
  });
  const opened = await Promise.all(altered.map((text) => openCursor(secret, scope, text)));
  expect(opened.filter((key) => key !== undefined)).toEqual([]);
});

it.each([
  ["status", "team", "github.com/equipo/proyecto", null, "queued"],
  ["list", "other", "github.com/equipo/proyecto", null, "queued"],
  ["list", "team", null, "github.com/equipo/proyecto", "queued"],
  ["list", "team", "github.com/equipo/proyecto", null, "claimed"],
  ["list", "team", "github.com/equipo/proyecto", null],
])("rejects a cursor of another scope: %s %s %s %s %s", async (...other) => {
  const cursor = await signCursor(secret, scope, sortKey);
  expect(await openCursor(secret, other, cursor)).toBeUndefined();
});

it("rejects a cursor signed with another secret", async () => {
  const cursor = await signCursor("another secret", scope, sortKey);
  expect(await openCursor(secret, scope, cursor)).toBeUndefined();
});

it("rejects text that is not exactly what Land produced", async () => {
  const cursor = await signCursor(secret, scope, sortKey);
  const texts = ["", "A", "ñ", "{}", btoa(sortKey), `${cursor}=`, ` ${cursor}`, `${cursor}A`];
  const opened = await Promise.all(texts.map((text) => openCursor(secret, scope, text)));
  expect(opened.filter((key) => key !== undefined)).toEqual([]);
});
