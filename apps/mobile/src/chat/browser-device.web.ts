import { MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_TOTAL_BYTES, type AttachmentUpload } from "@hermes-mobile/protocol";
import { readBase64 } from "./attachments";

type BrowserBattery = EventTarget & { readonly level: number };
type BatteryNavigator = Navigator & { getBattery?: () => Promise<BrowserBattery>; battery?: BrowserBattery };
const supportedImageType = /^image\/(?:png|jpeg|gif|webp)$/u;

function available(name: string) {
  if (typeof window === "undefined") return false;
  if (name === "mouse") return window.matchMedia?.("(any-pointer: fine)").matches === true;
  const navigator = window.navigator as BatteryNavigator;
  if (name === "battery") return typeof navigator.getBattery === "function" || typeof navigator.battery?.level === "number";
  if (!window.isSecureContext) return false;
  switch (name) {
    case "copy": return typeof navigator.clipboard?.writeText === "function";
    case "paste": return typeof navigator.clipboard?.read === "function";
    default: return false;
  }
}

async function writeText(text: string) {
  try { await window.navigator.clipboard.writeText(text); }
  catch (cause) { throw new Error("无法写入剪贴板，请检查浏览器的剪贴板权限。", { cause }); }
}

async function pasteImage(attachments: AttachmentUpload[]): Promise<AttachmentUpload> {
  if (attachments.length >= MAX_ATTACHMENTS) throw new Error("已达到单条消息的附件数量上限。");
  let image: Blob | undefined;
  try {
    const items = await window.navigator.clipboard.read();
    for (const item of items) {
      const mime = item.types.find((type) => supportedImageType.test(type));
      if (mime) { image = await item.getType(mime); break; }
    }
  } catch (cause) { throw new Error("无法读取剪贴板，请检查浏览器的剪贴板权限。", { cause }); }
  if (!image) throw new Error("剪贴板中没有支持的图片。");
  if (!supportedImageType.test(image.type)) throw new Error("剪贴板图片格式无效。");
  if (!image.size || image.size > MAX_ATTACHMENT_BYTES || attachments.reduce((sum, item) => sum + item.size, image.size) > MAX_ATTACHMENT_TOTAL_BYTES) {
    throw new Error("剪贴板图片为空或超过消息附件大小限制。");
  }
  const content_base64 = await readBase64(image);
  if (!content_base64) throw new Error("无法读取剪贴板图片。");
  return { name: "剪贴板图片." + image.type.slice(6), mime: image.type, size: image.size, content_base64 };
}

async function getBattery() {
  const navigator = window.navigator as BatteryNavigator;
  try {
    const battery = typeof navigator.getBattery === "function" ? await navigator.getBattery() : navigator.battery;
    if (battery) return battery;
  } catch (cause) { throw new Error("浏览器未允许读取设备电量。", { cause }); }
  throw new Error("当前浏览器未提供电量读数。");
}

function batteryLevel(battery: BrowserBattery) {
  return Number.isFinite(battery.level) && battery.level >= 0 && battery.level <= 1 ? battery.level : -1;
}

function observeBattery(update: (level: number) => void) {
  if (!available("battery")) return;
  let active = true;
  let battery: BrowserBattery | undefined;
  const changed = () => { if (active && battery) update(batteryLevel(battery)); };
  void getBattery().then((result) => {
    if (!active) return;
    battery = result;
    battery.addEventListener("levelchange", changed);
    changed();
  }).catch(() => { if (active) update(-1); });
  return () => {
    active = false;
    battery?.removeEventListener("levelchange", changed);
  };
}

export const browserDevice = { available, writeText, pasteImage, observeBattery, async getLevel() { return batteryLevel(await getBattery()); } };
