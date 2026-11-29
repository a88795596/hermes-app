import type { browserDevice as webDevice } from "./browser-device.web";

// Metro selects the browser implementation only for Web.
export const browserDevice: typeof webDevice | undefined = undefined;
