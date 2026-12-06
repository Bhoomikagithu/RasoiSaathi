export function getAdkBaseUrl(configuredUrl = ""): URL {
  const pageUrl = new URL(window.location.href);
  if (!configuredUrl || configuredUrl.startsWith("/")) {
    return new URL(pageUrl.origin);
  }
  const backendUrl = new URL(configuredUrl, pageUrl.origin);
  const usesLoopback = ["localhost", "127.0.0.1", "::1"].includes(backendUrl.hostname);
  const usesCodespacesBackend = backendUrl.hostname.endsWith(".app.github.dev");
  const usesCloudRun = pageUrl.hostname.endsWith(".run.app") || backendUrl.hostname.endsWith(".run.app");

  if (usesLoopback || usesCodespacesBackend || usesCloudRun) {
    return new URL(pageUrl.origin);
  }

  return backendUrl;
}
