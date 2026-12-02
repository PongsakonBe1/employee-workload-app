export const notificationRoles = ["staff", "admin", "superadmin"];
export const notificationAudiences = ["all", "staff", "admin"];

export function matchesNotificationGroup(profile, audience) {
  return profile?.active === true && notificationRoles.includes(profile.role) &&
    (audience === "all" || (audience === "admin" ? profile.role !== "staff" : profile.role === audience));
}

export function notificationToken(profile) {
  return typeof profile?.fcmToken === "string" ? profile.fcmToken.trim() : "";
}
