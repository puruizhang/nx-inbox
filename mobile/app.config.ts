import type { ExpoConfig, ConfigContext } from "expo/config";

export default ({ config }: ConfigContext): ExpoConfig => ({
  ...config,
  name: "Nx Inbox",
  slug: "nx-inbox",
  version: "0.9.1",
  orientation: "portrait",
  scheme: "nxinbox",
  userInterfaceStyle: "automatic",
  newArchEnabled: false,
  icon: "./assets/icon.png",
  splash: {
    image: "./assets/splash-icon.png",
    resizeMode: "contain",
    backgroundColor: "#0f766e",
  },
  ios: {
    bundleIdentifier: "com.nxinbox.mobile",
    supportsTablet: false,
    entitlements: {
      "com.apple.security.application-groups": ["group.com.nxinbox.mobile"],
    },
    infoPlist: {
      NSFaceIDUsageDescription: "用于外发邮件前的人类确认与生物识别解锁",
      NSCameraUsageDescription: "用于扫描桌面端 Nx Inbox 配对二维码",
    },
  },
  android: {
    package: "com.nxinbox.mobile",
    allowBackup: false,
    adaptiveIcon: {
      foregroundImage: "./assets/adaptive-icon.png",
      backgroundColor: "#0f766e",
    },
    permissions: [
      "android.permission.CAMERA",
      "android.permission.USE_BIOMETRIC",
      "android.permission.POST_NOTIFICATIONS",
    ],
    intentFilters: [
      {
        action: "VIEW",
        autoVerify: false,
        data: [
          { scheme: "nxinbox", host: "pair" },
          { scheme: "nxinbox", host: "oauth-complete" },
          { scheme: "nxinbox", host: "gate", pathPrefix: "/" },
        ],
        category: ["BROWSABLE", "DEFAULT"],
      },
    ],
  },
  plugins: [
    "expo-router",
    "expo-sqlite",
    [
      "expo-secure-store",
      {
        configureAndroidBackup: false,
      },
    ],
    [
      "expo-local-authentication",
      {
        faceIDPermission: "用于外发邮件前的人类确认与生物识别解锁",
      },
    ],
    [
      "expo-camera",
      {
        cameraPermission: "允许 Nx Inbox 使用相机扫描桌面端配对二维码",
        recordAudioAndroid: false,
      },
    ],
    [
      "expo-notifications",
      {
        icon: "./assets/notification-icon.png",
        color: "#0f766e",
      },
    ],
    [
      "expo-build-properties",
      {
        android: {
          compileSdkVersion: 35,
          targetSdkVersion: 35,
          minSdkVersion: 24,
          usesCleartextTraffic: true,
        },
        ios: {
          deploymentTarget: "15.1",
        },
      },
    ],
  ],
  experiments: {
    typedRoutes: true,
  },
});
