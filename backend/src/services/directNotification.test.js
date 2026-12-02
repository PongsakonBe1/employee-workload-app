import { describe, expect, it, vi } from "vitest";
import { createDirectNotification, createGroupNotification } from "./directNotification.js";

function setup(role = "admin", options = {}) {
  const users = new Map([
    ["sender", { role, active: options.senderActive ?? true, email: "operator@example.test" }],
    ["selected", { role: "staff", active: options.targetActive ?? true, fcmToken: options.token ?? "synthetic-selected-device" }],
    ["other", { role: "staff", active: true, fcmToken: "synthetic-unrelated-device" }],
    ["other-admin", { role: "admin", active: true, fcmToken: "synthetic-admin-device" }],
    ["inactive", { role: "staff", active: false, fcmToken: "synthetic-inactive-device" }],
  ]);
  const saved = new Map([...users].map(([id, profile]) => ["users/" + id, profile]));
  const sendToTokens = vi.fn().mockResolvedValue({ successCount: 1, failureCount: 0 });
  const firestore = {
    collection(name) {
      return { where: () => ({ group: name }), doc(id) {
        const path = name + "/" + id;
        return { path, update: async fields => saved.set(path, { ...saved.get(path), ...fields }) };
      } };
    },
    runTransaction: callback => callback({
      get: async ref => ref.group === "users"
        ? { docs: [...users.values()].map(profile => ({ data: () => profile })) }
        : { data: () => saved.get(ref.path) },
      create(ref, value) {
        if (saved.has(ref.path)) throw Error("Unexpected duplicate");
        saved.set(ref.path, value);
      },
      update(ref, fields) {
        saved.set(ref.path, { ...saved.get(ref.path), ...fields });
      },
    }),
  };
  const getFirebase = () => ({
    firestore: () => firestore,
    auth: () => ({ verifyIdToken: async () => ({ uid: "sender", email: "operator@example.test", email_verified: true }) }),
  });
  const service = options.group ? createGroupNotification : createDirectNotification;
  const send = service({ getFirebase, sendToTokens, timestamp: () => "synthetic-time", pushEnabled: () => options.pushEnabled ?? true });

  async function submit(changes = {}, authorization = "Bearer synthetic-id-token") {
    const result = {};
    const request = {
      get: () => authorization,
      body: { requestId: "653c6592-b083-42d1-a6a3-280597af8908", recipientId: "selected", audience: "staff", inApp: true,
        kind: "quick-log", title: "Test title", message: "Test message", push: true, ...changes },
    };
    await send(request, {
      set() {}, json: value => { Object.assign(result, { status: 200, ...value }); },
      sendStatus: status => { result.status = status; },
    });
    return result;
  }
  const notifications = () => [...saved].flatMap(([path, value]) => path.startsWith("notifications/") ? [value] : []);
  const profile = () => saved.get("users/selected");
  const replaceToken = token => saved.set("users/selected", { ...profile(), fcmToken: token });
  return { sendToTokens, submit, notifications, profile, replaceToken };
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

  it.each([false, true])("clears only the rejected token and replays the result (replacement in flight: %s)", async renewed => {
    const qa = setup();
    qa.sendToTokens.mockImplementationOnce(async () => {
      if (renewed) qa.replaceToken("synthetic-renewed-device");
      return { successCount: 0, failureCount: 1,
        responses: [{ success: false, error: { code: "messaging/registration-token-not-registered" } }] };
    });

    expect(await qa.submit()).toMatchObject({ inApp: true, push: "registration_expired" });
    expect(await qa.submit()).toMatchObject({ push: "registration_expired", repeated: true });
    expect(qa.profile()).toMatchObject({ active: true, fcmToken: renewed ? "synthetic-renewed-device" : null });
    expect(qa.notifications()).toHaveLength(1);
    expect(qa.sendToTokens).toHaveBeenCalledTimes(1);

    const next = await qa.submit({ requestId: "538ad040-c6d5-4152-be92-2e58a45bcc7c" });
    expect(next.push).toBe(renewed ? "accepted" : "not_enabled");
    if (renewed) expect(qa.sendToTokens.mock.lastCall[0]).toEqual(["synthetic-renewed-device"]);
    else expect(qa.sendToTokens).toHaveBeenCalledTimes(1);
  });

  it("retains a token after a temporary provider failure", async () => {
    const qa = setup();
    qa.sendToTokens.mockResolvedValueOnce({ successCount: 0, failureCount: 1,
      responses: [{ success: false, error: { code: "messaging/server-unavailable" } }] });
    expect(await qa.submit()).toMatchObject({ inApp: true, push: "failed" });
    expect(qa.profile().fcmToken).toBe("synthetic-selected-device");
  });
});

describe("group operator notifications", () => {
  it.each(["admin", "staff"])("does not allow %s to send to any group", async role => {
    const qa = setup(role, { group: true });
    expect(await qa.submit()).toEqual({ status: 403 });
    expect(qa.notifications()).toEqual([]);
    expect(qa.sendToTokens).not.toHaveBeenCalled();
  });

  it("selects only active Staff tokens, writes one group entry and reuses the result when retried", async () => {
    const qa = setup("superadmin", { group: true, pushEnabled: false });
    qa.sendToTokens.mockResolvedValue({ successCount: 2, failureCount: 0 });
    expect(await qa.submit()).toEqual({ status: 200, inApp: true, push: "accepted", repeated: false, recipientCount: 2, acceptedCount: 2, failedCount: 0 });
    expect(await qa.submit()).toMatchObject({ repeated: true, recipientCount: 2, acceptedCount: 2 });
    expect(await qa.submit({ audience: "all" })).toEqual({ status: 409 });
    expect(qa.notifications()).toMatchObject([{ userId: "staff", type: "broadcast" }]);
    expect(qa.sendToTokens).toHaveBeenCalledExactlyOnceWith(["synthetic-selected-device", "synthetic-unrelated-device"],
      "Test title", "Test message", expect.objectContaining({ type: "announcement" }));
  });

  it("allows Push-only for the admin group and leaves the bell unchanged", async () => {
    const qa = setup("superadmin", { group: true });
    expect(await qa.submit({ inApp: false, audience: "admin" })).toMatchObject({ inApp: false, push: "accepted", recipientCount: 2 });
    expect(qa.notifications()).toHaveLength(0);
    expect(qa.sendToTokens.mock.calls[0][0]).toEqual(["synthetic-admin-device"]);
  });

  it("rejects an unknown audience and a draft with both channels off", async () => {
    const qa = setup("superadmin", { group: true });
    expect(await qa.submit({ audience: "unknown" })).toEqual({ status: 400 });
    expect(await qa.submit({ inApp: false, push: false })).toEqual({ status: 400 });
    expect(qa.sendToTokens).not.toHaveBeenCalled();
  });
});
