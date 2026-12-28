import assert from "node:assert/strict";
import test from "node:test";
import { scheduleInspections } from "../build/core/tool-scheduler.js";

test("inspections overlap execution but publish results in logical order", async () => {
  const secondFinished = Promise.withResolvers();
  const published = [];
  const repeated = await scheduleInspections([1, 2], async (item, ready, publish) => {
    ready();
    if (item === 1) await secondFinished.promise;
    else secondFinished.resolve();
    await publish;
    published.push(item);
    return item === 2;
  });
  assert.deepEqual(published, [1, 2]);
  assert.equal(repeated, true);
});
