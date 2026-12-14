const configuredAdminEmail = (process.env.CLUSTER_ADMIN_EMAIL || "sagbo1035@gmail.com")
  .trim()
  .toLowerCase();

export function isClusterAdmin(user) {
  return Boolean(
    user?.emailVerified === true &&
      typeof user.email === "string" &&
      user.email.trim().toLowerCase() === configuredAdminEmail,
  );
}
