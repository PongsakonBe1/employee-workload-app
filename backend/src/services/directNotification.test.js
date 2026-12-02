import { describe, expect, it, vi } from "vitest";
import { createDirectNotification } from "./directNotification.js";

function setup(role = "admin", options = {}) {
  const users = new Map([
    ["sender", { role, active: options.senderActive ?? true, email: "operator@example.test" }],
    ["selected", { role: "staff", active: options.targetActive ?? true, fcmToken: options.token ?? "synthetic-selected-device" }],
    ["other", { role: "staff", active: true, fcmToken: "synthetic-unrelated-device" }],
  ]);
  const saved = new Map([...users].map(([id, profile]) => ["users/" + id, profile]));
  const sendToTokens = vi.fn().mockResolvedValue({ successCount: 1, failureCount: 0 });
  const firestore = {
    collection(name) {
      return { doc(id) {
        const path = name + "/" + id;
        return { path, update: async fields => saved.set(path, { ...saved.get(path), ...fields }) };
      } };
    },
    runTransaction: callback => callback({
      get: async ref => ({ data: () => saved.get(ref.path) }),
      create(ref, value) {
        if (saved.has(ref.path)) throw Error("Unexpected duplicate");
        saved.set(ref.path, value);
      },
    }),
  };
  const getFirebase = () => ({
    firestore: () => firestore,
    auth: () => ({ verifyIdToken: async () => ({ uid: "sender", email: "operator@example.test", email_verified: true }) }),
  });
  const send = createDirectNotification({ getFirebase, sendToTokens, timestamp: () => "synthetic-time", pushEnabled: () => options.pushEnabled ?? true });

  async function submit(changes = {}, authorization = "Bearer synthetic-id-token") {
    const result = {};
    const request = {
      get: () => authorization,
      body: { requestId: "653c6592-b083-42d1-a6a3-280597af8908", recipientId: "selected", kind: "quick-log", title: "Test title", message: "Test message", push: true, ...changes },
    };
    await send(request, {
      set() {}, json: value => { Object.assign(result, { status: 200, ...value }); },
      sendStatus: status => { result.status = status; },
    });
    return result;
  }
  const notifications = () => [...saved].flatMap(([path, value]) => path.startsWith("notifications/") ? [value] : []);
  return { sendToTokens, submit, notifications };
}

describe("direct operator notifications", () => {
  it.each(["admin", "superadmin"])("lets %s send once to the selected recipient and prevents payload changes on retry", async role => {
    const qa = setup(role);
    expect(await qa.submit()).toEqual({ status: 200, inApp: true, push: "accepted", repeated: false });
    expect(await qa.submit()).toEqual({ status: 200, inApp: true, push: "accepted", repeated: true });
    expect(await qa.submit({ recipientId: "other" })).toEqual({ status: 409 });
    expect(qa.notifications()).toMatchObject([{ userId: "selected", kind: "quick-log", url: "/worklogs/new" }]);
    expect(qa.sendToTokens).toHaveBeenCalledExactlyOnceWith(["synthetic-selected-device"], expect.any(String), expect.any(String),
      expect.objectContaining({ type: "direct", url: "/worklogs/new" }));
  });

  it.each([
    ["staff", {}, {}, 403],
    ["admin", { senderActive: false }, {}, 403],
    ["admin", { targetActive: false }, {}, 422],
    ["admin", {}, { recipientId: "all" }, 400],
    ["admin", {}, { recipientId: "../other" }, 400],
  ])("rejects disallowed sends by %s", async (role, options, changes, status) => {
    const qa = setup(role, options);
    expect(await qa.submit(changes)).toEqual({ status });
    expect(qa.notifications()).toEqual([]);
    expect(qa.sendToTokens).not.toHaveBeenCalled();
  });

  it.each([
    [{ pushEnabled: false }, {}, "disabled"],
    [{ token: "" }, {}, "not_enabled"],
    [{}, { push: false }, "not_requested"],
  ])("stores the bell notification without a push when unavailable or unrequested", async (options, changes, push) => {
    const qa = setup("admin", options);
    expect(await qa.submit(changes)).toMatchObject({ inApp: true, push });
    expect(qa.notifications()).toHaveLength(1);
    expect(qa.sendToTokens).not.toHaveBeenCalled();
  });

  it("does not resend when transmission times out", async () => {
    const qa = setup();
    qa.sendToTokens.mockRejectedValueOnce(Error("Synthetic timeout"));
    expect(await qa.submit()).toMatchObject({ inApp: true, push: "unknown" });
    expect(await qa.submit()).toMatchObject({ inApp: true, push: "unknown", repeated: true });
    expect(qa.sendToTokens).toHaveBeenCalledTimes(1);
  });
});
