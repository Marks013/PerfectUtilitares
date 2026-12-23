const LOCAL_ORIGIN = "http://local.invalid";

/**
 * Only a path of this site. The address is resolved before it is trusted:
 * browsers read "\" as "/" and ignore tabs, so "/\host" leaves the site.
 */
export function safeCallbackUrl(value: unknown) {
  if (typeof value === "string" && value.startsWith("/") && URL.canParse(value, LOCAL_ORIGIN)) {
    const url = new URL(value, LOCAL_ORIGIN);
    const path = `${url.pathname}${url.search}${url.hash}`;
    if (url.origin === LOCAL_ORIGIN && !path.startsWith("//")) return path;
  }
  return "/dashboard";
}
