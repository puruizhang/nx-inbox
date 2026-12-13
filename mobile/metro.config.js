const fs = require("fs");
const path = require("path");
const { getDefaultConfig } = require("expo/metro-config");

const projectRoot = __dirname;
const contractRoot = path.resolve(projectRoot, "../src/contract");

const config = getDefaultConfig(projectRoot);

config.watchFolders = [...(config.watchFolders ?? []), contractRoot];
config.resolver.nodeModulesPaths = [path.resolve(projectRoot, "node_modules")];

const defaultResolveRequest = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  // ../src/contract uses NodeNext `.js` extensions for TS files; map them back to `.ts` for Metro.
  if (
    moduleName.endsWith(".js") &&
    (context.originModulePath.startsWith(contractRoot) || moduleName.includes("/src/contract/"))
  ) {
    const candidate = path.resolve(
      path.dirname(context.originModulePath),
      moduleName.replace(/\.js$/, ".ts"),
    );
    if (fs.existsSync(candidate)) {
      return { type: "sourceFile", filePath: candidate };
    }
  }
  if (defaultResolveRequest) {
    return defaultResolveRequest(context, moduleName, platform);
  }
  return context.resolveRequest(context, moduleName, platform);
};

module.exports = config;
