import { describe, expect, it, vi } from "vitest";
import { fetchRates, FxProviderError } from "./provider";

const unix = (iso: string) => Date.parse(iso) / 1000;

function provider(body: Record<string, unknown>) {
  return vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => body,
  }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

const today = new Date("2026-12-30T02:30:00Z");

describe("fetchRates", () => {
  it("asks for a fresh response rather than a cached one", async () => {
    const fetchImpl = provider({
      result: "success",
      time_last_update_unix: unix("2026-12-30T00:02:31Z"),
      rates: { KES: 130.09 },
    });
    await fetchRates("USD", fetchImpl, today);

    const init = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(init).toMatchObject({ cache: "no-store" });
  });

  it("returns the tracked pairs dated to the provider's day", async () => {
    const out = await fetchRates(
      "USD",
      provider({
        result: "success",
        time_last_update_unix: unix("2026-12-30T00:02:31Z"),
        rates: { KES: 130.09, EUR: 0.94, JPY: 156.2 },
      }),
      today,
    );

    expect(out.asOf).toEqual(new Date("2026-12-30T00:00:00Z"));
    expect(out.rates).toEqual({ KES: 130.09, EUR: 0.94 });
  });

  it("accepts yesterday's rates, which is normal just after midnight", async () => {
    const out = await fetchRates(
      "USD",
      provider({
        result: "success",
        time_last_update_unix: unix("2026-12-29T00:02:31Z"),
        rates: { KES: 129.9 },
      }),
      today,
    );
    expect(out.asOf).toEqual(new Date("2026-12-29T00:00:00Z"));
  });

  it("fails on a response weeks old instead of storing it as today's", async () => {
    const stale = provider({
      result: "success",
      time_last_update_unix: unix("2026-11-07T00:02:31Z"),
      rates: { KES: 129.94 },
    });

    await expect(fetchRates("USD", stale, today)).rejects.toThrow(FxProviderError);
    await expect(fetchRates("USD", stale, today)).rejects.toThrow(
      "rates dated 2026-11-07, 53 days old",
    );
  });
});
