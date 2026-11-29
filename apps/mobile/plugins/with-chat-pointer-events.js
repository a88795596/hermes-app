const { withAppDelegate, withMainApplication } = require("expo/config-plugins");

function insertAfter(source, pattern, line) {
  if (source.includes(line)) return source;
  if (!pattern.test(source)) throw new Error("无法在 Expo 原生启动模板中启用鼠标指针事件。");
  return source.replace(pattern, (match) => match + "\n    " + line);
}

module.exports = function withChatPointerEvents(config) {
  config = withAppDelegate(config, (result) => {
    result.modResults.contents = insertAfter(result.modResults.contents,
      /didFinishLaunchingWithOptions\s+launchOptions:[^{}]*?->\s*Bool\s*\{/u, "RCTSetDispatchW3CPointerEvents(true)");
    return result;
  });
  return withMainApplication(config, (result) => {
    result.modResults.contents = insertAfter(result.modResults.contents, /override fun onCreate\(\)\s*\{\s*super\.onCreate\(\)/u,
      "com.facebook.react.config.ReactFeatureFlags.dispatchPointerEvents = true");
    return result;
  });
};
