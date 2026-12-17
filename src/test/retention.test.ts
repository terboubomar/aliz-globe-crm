import { describe, expect, it } from "vitest";

describe("data retention", () => {
  it("removes personal details after 2 years and photos after 6 months", async () => {
    const { cutoffs, RETENTION } = await import("@/functions/retention.server");
    const c = cutoffs(new Date("2026-11-01T00:00:00Z"));
    expect(RETENTION).toEqual({ personalYears: 2, photoMonths: 6 });
    expect(c.personal.toISOString()).toBe("2024-11-01T00:00:00.000Z");
    expect(c.photos.toISOString()).toBe("2026-05-01T00:00:00.000Z");
    expect(c.markers.toISOString()).toBe("2026-10-31T00:00:00.000Z");
  });

  it("deletes photos of complaints that no longer exist, once a day old", async () => {
    const { removeOrphanPhotos } = await import("@/functions/retention.server");
    const gone = "d2febfd8-aed5-420b-9f08-dae60f264f96";
    const live = "3f5ff6ab-16d5-404c-a5d2-115a9919b98c";
    const removed: string[][] = [];
    const listing: Record<string, { name: string; created_at?: string | null }[]> = {
      t: [{ name: gone }, { name: live }, { name: "not-a-complaint" }],
      [`t/${gone}`]: [
        { name: "old.jpg", created_at: "2026-11-22T16:47:31Z" },
        { name: "new.jpg", created_at: "2026-12-17T09:00:00Z" },
      ],
    };
    const db = {
      storage: {
        from: () => ({
          list: async (path: string) => ({ data: listing[path] ?? [] }),
          remove: async (keys: string[]) => {
            removed.push(keys);
          },
        }),
      },
      from: () => ({
        select: () => ({
          in: async (_c: string, ids: string[]) => ({
            data: ids.filter((i) => i === live).map((id) => ({ id })),
          }),
        }),
      }),
    };
    expect(await removeOrphanPhotos(db, new Date("2026-12-17T10:00:00Z"))).toBe(1);
    expect(removed).toEqual([[`t/${gone}/old.jpg`]]);
  });
});
