import React, { useEffect, useRef, useState } from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Alert,
  LayoutChangeEvent,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import * as Haptics from "expo-haptics";
import * as LocalAuthentication from "expo-local-authentication";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { AppIcon } from "@/components/AppIcon";
import { RADIUS, useTheme } from "@/theme/tokens";

const THUMB_SIZE = 48;
const TRACK_PADDING = 4;
const TRIGGER_RATIO = 0.88;
const LONG_PRESS_DURATION_MS = 1200;

interface TactileSendSliderProps {
  dryRun: boolean;
  biometricEnabled: boolean;
  lockedReason: string | null;
  submitting: boolean;
  sendingInProgress?: boolean;
  onTriggerSend: () => Promise<void>;
  onBiometricStateChange?: (verifying: boolean) => void;
}

export function TactileSendSlider({
  dryRun,
  biometricEnabled,
  lockedReason,
  submitting,
  sendingInProgress = false,
  onTriggerSend,
  onBiometricStateChange,
}: TactileSendSliderProps) {
  const palette = useTheme();
  const [trackWidth, setTrackWidth] = useState(0);
  const [screenReaderEnabled, setScreenReaderEnabled] = useState(false);
  const [holdProgress, setHoldProgress] = useState(0);

  const translateX = useSharedValue(0);
  const maxTravel = Math.max(0, trackWidth - THUMB_SIZE - TRACK_PADDING * 2);
  const detentStage = useRef(0);
  const holdTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const busyRef = useRef(false);

  useEffect(() => {
    let mounted = true;
    AccessibilityInfo.isScreenReaderEnabled()
      .then((enabled) => {
        if (mounted) setScreenReaderEnabled(enabled);
      })
      .catch(() => undefined);

    const sub = AccessibilityInfo.addEventListener("screenReaderChanged", (enabled) => {
      setScreenReaderEnabled(enabled);
    });
    return () => {
      mounted = false;
      sub.remove();
    };
  }, []);

  useEffect(() => {
    if (!submitting) {
      busyRef.current = false;
      translateX.value = withSpring(0, { damping: 18, stiffness: 180 });
      detentStage.current = 0;
    }
  }, [submitting, translateX]);

  const disabled = Boolean(lockedReason) || submitting || sendingInProgress;

  const fireDetent = (stage: number) => {
    if (stage <= detentStage.current) return;
    detentStage.current = stage;
    if (stage === 1) {
      void Haptics.selectionAsync();
    } else if (stage === 2) {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    } else if (stage === 3) {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    }
  };

  const resetDetent = () => {
    detentStage.current = 0;
  };

  const verifyBiometricAndSend = async () => {
    if (busyRef.current || disabled) return;
    busyRef.current = true;
    try {
      if (!dryRun && biometricEnabled) {
        const hasHardware = await LocalAuthentication.hasHardwareAsync();
        const enrolled = hasHardware ? await LocalAuthentication.isEnrolledAsync() : false;
        if (hasHardware && enrolled) {
          onBiometricStateChange?.(true);
          const result = await LocalAuthentication.authenticateAsync({
            promptMessage: "确认真实发送邮件",
            cancelLabel: "取消",
            fallbackLabel: "使用设备密码",
            disableDeviceFallback: false,
          });
          onBiometricStateChange?.(false);
          if (!result.success) {
            void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
            translateX.value = withSpring(0, { damping: 18, stiffness: 180 });
            busyRef.current = false;
            return;
          }
        }
      }

      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await onTriggerSend();
    } catch {
      busyRef.current = false;
      translateX.value = withSpring(0, { damping: 18, stiffness: 180 });
    }
  };

  const panGesture = Gesture.Pan()
    .enabled(!disabled && !screenReaderEnabled && maxTravel > 12)
    .onUpdate((event) => {
      const clamped = Math.max(0, Math.min(maxTravel, event.translationX));
      translateX.value = clamped;
      const ratio = maxTravel > 0 ? clamped / maxTravel : 0;
      if (ratio >= TRIGGER_RATIO) {
        runOnJS(fireDetent)(3);
      } else if (ratio >= 0.6) {
        runOnJS(fireDetent)(2);
      } else if (ratio >= 0.3) {
        runOnJS(fireDetent)(1);
      }
    })
    .onEnd(() => {
      const ratio = maxTravel > 0 ? translateX.value / maxTravel : 0;
      if (ratio >= TRIGGER_RATIO) {
        translateX.value = withTiming(maxTravel, { duration: 90 });
        runOnJS(verifyBiometricAndSend)();
      } else {
        translateX.value = withSpring(0, { damping: 16, stiffness: 200 });
        runOnJS(resetDetent)();
      }
    });

  const thumbAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: translateX.value }],
  }));

  const fillAnimatedStyle = useAnimatedStyle(() => ({
    width: Math.max(THUMB_SIZE + TRACK_PADDING * 2, translateX.value + THUMB_SIZE + TRACK_PADDING * 2),
  }));

  const onTrackLayout = (e: LayoutChangeEvent) => {
    setTrackWidth(e.nativeEvent.layout.width);
  };

  const clearHoldTimer = () => {
    if (holdTimerRef.current) {
      clearInterval(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    setHoldProgress(0);
  };

  const handleAccessiblePressIn = () => {
    if (disabled) return;
    const started = Date.now();
    void Haptics.selectionAsync();
    holdTimerRef.current = setInterval(() => {
      const elapsed = Date.now() - started;
      const pct = Math.min(1, elapsed / LONG_PRESS_DURATION_MS);
      setHoldProgress(pct);
      if (pct >= 1) {
        clearHoldTimer();
        Alert.alert(
          dryRun ? "确认单次模拟发送？" : "确认真实发送邮件？",
          dryRun
            ? "本次仅做 dry-run 演练，不会真实外发。"
            : "邮件发出后无法撤回，服务端将立即清除正文与附件快照。",
          [
            { text: "取消", style: "cancel" },
            {
              text: dryRun ? "执行 Dry-Run" : "确认发出",
              style: dryRun ? "default" : "destructive",
              onPress: () => {
                void verifyBiometricAndSend();
              },
            },
          ],
        );
      }
    }, 50);
  };

  const trackBg = sendingInProgress
    ? palette.infoBg
    : disabled
      ? palette.disabledBg
      : dryRun
        ? palette.warnBg
        : palette.surfaceMuted;

  const trackBorder = sendingInProgress
    ? palette.infoBorder
    : disabled
      ? palette.uiBorder
      : dryRun
        ? palette.warnBorder
        : palette.accentBorder;

  const thumbBg = sendingInProgress
    ? palette.info
    : disabled
      ? palette.disabledFg
      : dryRun
        ? palette.warn
        : palette.accent;

  const thumbIconColor = dryRun ? "#ffffff" : disabled ? palette.card : palette.accentPrimaryFg;

  const labelText = sendingInProgress
    ? "投递中（409），请手动刷新"
    : lockedReason
      ? lockedReason
      : submitting
        ? dryRun
          ? "正在模拟发送…"
          : "正在提交发送…"
        : dryRun
          ? "右滑执行单次 Dry-Run 模拟"
          : biometricEnabled
            ? "右滑 + 生物识别确认发送"
            : "右滑确认发出邮件";

  const labelColor = sendingInProgress
    ? palette.info
    : disabled
      ? palette.disabledFg
      : dryRun
        ? palette.warn
        : palette.accentInk;

  if (screenReaderEnabled) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ disabled }}
        accessibilityLabel={
          disabled ? labelText : dryRun ? "长按 1.2 秒执行单次模拟发送" : "长按 1.2 秒确认发送邮件"
        }
        disabled={disabled}
        onPressIn={handleAccessiblePressIn}
        onPressOut={clearHoldTimer}
        style={[
          styles.accessibleButton,
          {
            backgroundColor: disabled ? palette.disabledBg : dryRun ? palette.warn : palette.accent,
            borderColor: disabled ? palette.uiBorder : dryRun ? palette.warnBorder : palette.accentBorder,
          },
        ]}
      >
        <View
          style={[
            styles.accessibleFill,
            {
              width: `${Math.round(holdProgress * 100)}%`,
              backgroundColor: "rgba(255,255,255,0.22)",
            },
          ]}
        />
        {submitting ? (
          <ActivityIndicator color={palette.accentPrimaryFg} size="small" />
        ) : (
          <AppIcon
            name={disabled ? "lock" : "shield"}
            size={20}
            color={disabled ? palette.disabledFg : dryRun ? "#ffffff" : palette.accentPrimaryFg}
          />
        )}
        <Text
          style={[
            styles.accessibleText,
            { color: disabled ? palette.disabledFg : dryRun ? "#ffffff" : palette.accentPrimaryFg },
          ]}
        >
          {disabled ? labelText : dryRun ? "长按 1.2s 模拟发送" : "长按 1.2s 确认发送"}
        </Text>
      </Pressable>
    );
  }

  return (
    <GestureDetector gesture={panGesture}>
      <View
        onLayout={onTrackLayout}
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={labelText}
        style={[
          styles.track,
          {
            backgroundColor: trackBg,
            borderColor: trackBorder,
          },
        ]}
      >
        {!disabled ? (
          <Animated.View
            style={[
              styles.fill,
              {
                backgroundColor: dryRun ? "rgba(180, 83, 9, 0.16)" : palette.accentSelected,
              },
              fillAnimatedStyle,
            ]}
          />
        ) : null}

        <View style={styles.labelContainer} pointerEvents="none">
          <Text
            numberOfLines={1}
            style={[
              styles.label,
              {
                color: labelColor,
                paddingLeft: disabled ? 16 : THUMB_SIZE + 12,
                paddingRight: 16,
              },
            ]}
          >
            {labelText}
          </Text>
        </View>

        <Animated.View
          style={[
            styles.thumb,
            {
              backgroundColor: thumbBg,
            },
            thumbAnimatedStyle,
          ]}
        >
          {submitting ? (
            <ActivityIndicator color={thumbIconColor} size="small" />
          ) : (
            <AppIcon
              name={disabled ? "lock" : "chevrons-right"}
              size={22}
              color={thumbIconColor}
            />
          )}
        </Animated.View>
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  track: {
    height: 56,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    padding: TRACK_PADDING,
    justifyContent: "center",
    overflow: "hidden",
    position: "relative",
  },
  fill: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    borderRadius: RADIUS.pill,
  },
  labelContainer: {
    ...StyleSheet.absoluteFillObject,
    justifyContent: "center",
    alignItems: "center",
  },
  label: {
    fontSize: 14,
    fontWeight: "600",
    letterSpacing: 0.2,
  },
  thumb: {
    width: THUMB_SIZE,
    height: THUMB_SIZE,
    borderRadius: RADIUS.pill,
    justifyContent: "center",
    alignItems: "center",
    shadowColor: "#042f2e",
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.18,
    shadowRadius: 4,
    elevation: 3,
  },
  accessibleButton: {
    height: 56,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
    overflow: "hidden",
    position: "relative",
  },
  accessibleFill: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
  },
  accessibleText: {
    fontSize: 15,
    fontWeight: "700",
  },
});
