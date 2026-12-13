import React from "react";
import Svg, { Circle, Line, Path, Polygon, Polyline, Rect } from "react-native-svg";

export type AppIconName =
  | "shield"
  | "inbox"
  | "settings"
  | "search"
  | "plus"
  | "back"
  | "lock"
  | "warn"
  | "warning"
  | "check"
  | "clock"
  | "calendar"
  | "paperclip"
  | "archive"
  | "star"
  | "trash"
  | "reply"
  | "forward"
  | "qr"
  | "chevron-down"
  | "chevrons-right"
  | "refresh"
  | "user"
  | "logout"
  | "close"
  | "menu"
  | "mail"
  | "send"
  | "sparkles"
  | "server"
  | "eye"
  | "eye-off"
  | "key"
  | "draft"
  | "more"
  | "copy"
  | "download"
  | "folder"
  | "chevron-up"
  | "chevron-right";

interface AppIconProps {
  name: AppIconName;
  size?: number;
  color?: string;
  strokeWidth?: number;
}

export function AppIcon({ name, size = 20, color = "#0c1a1e", strokeWidth = 1.75 }: AppIconProps) {
  const common = {
    stroke: color,
    strokeWidth,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    fill: "none" as const,
  };

  const renderPaths = () => {
    switch (name) {
      case "shield":
        return (
          <>
            <Path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" {...common} />
            <Path d="m9 12 2 2 4-4" {...common} />
          </>
        );
      case "inbox":
        return (
          <>
            <Polyline points="22 12 16 12 14 15 10 15 8 12 2 12" {...common} />
            <Path
              d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"
              {...common}
            />
          </>
        );
      case "settings":
        return (
          <>
            <Circle cx="12" cy="12" r="3" {...common} />
            <Path
              d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2v.2a2 2 0 1 1-4 0v-.1A1.7 1.7 0 0 0 7.1 19.7l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0-1.2-2.9H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.2-2.9l-.1-.1A2 2 0 1 1 7 4.2l.1.1a1.7 1.7 0 0 0 2.9-1.2V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 2.9 1.2l.1-.1A2 2 0 1 1 19.8 7l-.1.1a1.7 1.7 0 0 0 1.2 2.9h.1a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"
              {...common}
            />
          </>
        );
      case "search":
        return (
          <>
            <Circle cx="11" cy="11" r="8" {...common} />
            <Line x1="21" y1="21" x2="16.65" y2="16.65" {...common} />
          </>
        );
      case "plus":
        return (
          <>
            <Line x1="12" y1="5" x2="12" y2="19" {...common} />
            <Line x1="5" y1="12" x2="19" y2="12" {...common} />
          </>
        );
      case "back":
        return <Polyline points="15 18 9 12 15 6" {...common} />;
      case "lock":
        return (
          <>
            <Rect x="3" y="11" width="18" height="11" rx="2" {...common} />
            <Path d="M7 11V7a5 5 0 0 1 10 0v4" {...common} />
          </>
        );
      case "warn":
      case "warning":
        return (
          <>
            <Path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" {...common} />
            <Line x1="12" y1="9" x2="12" y2="13" {...common} />
            <Line x1="12" y1="17" x2="12.01" y2="17" {...common} />
          </>
        );
      case "check":
        return <Polyline points="20 6 9 17 4 12" {...common} />;
      case "clock":
        return (
          <>
            <Circle cx="12" cy="12" r="10" {...common} />
            <Polyline points="12 6 12 12 16 14" {...common} />
          </>
        );
      case "calendar":
        return (
          <>
            <Rect x="3" y="4" width="18" height="18" rx="2" {...common} />
            <Line x1="16" y1="2" x2="16" y2="6" {...common} />
            <Line x1="8" y1="2" x2="8" y2="6" {...common} />
            <Line x1="3" y1="10" x2="21" y2="10" {...common} />
          </>
        );
      case "paperclip":
        return (
          <Path
            d="M21.4 11.1 12.1 20.4a5.5 5.5 0 1 1-7.8-7.8L14.9 2a3.5 3.5 0 1 1 5 5L9.9 16.5a1.5 1.5 0 0 1-2.1-2.1l8.5-8.5"
            {...common}
          />
        );
      case "archive":
        return (
          <>
            <Rect x="2" y="4" width="20" height="5" rx="1" {...common} />
            <Path d="M4 9v9a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9" {...common} />
            <Line x1="10" y1="13" x2="14" y2="13" {...common} />
          </>
        );
      case "star":
        return (
          <Polygon
            points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"
            {...common}
          />
        );
      case "trash":
        return (
          <>
            <Line x1="3" y1="6" x2="21" y2="6" {...common} />
            <Path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" {...common} />
            <Path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" {...common} />
          </>
        );
      case "reply":
        return (
          <>
            <Polyline points="9 17 4 12 9 7" {...common} />
            <Path d="M20 18v-2a4 4 0 0 0-4-4H4" {...common} />
          </>
        );
      case "forward":
        return (
          <>
            <Polyline points="15 17 20 12 15 7" {...common} />
            <Path d="M4 18v-2a4 4 0 0 1 4-4h12" {...common} />
          </>
        );
      case "qr":
        return (
          <>
            <Rect x="3" y="3" width="7" height="7" rx="1" {...common} />
            <Rect x="14" y="3" width="7" height="7" rx="1" {...common} />
            <Rect x="3" y="14" width="7" height="7" rx="1" {...common} />
            <Path d="M14 14h3v3h-3zM19 14v3h2M14 20h7M19 19v2" {...common} />
          </>
        );
      case "chevron-down":
        return <Polyline points="6 9 12 15 18 9" {...common} />;
      case "chevrons-right":
        return (
          <>
            <Polyline points="13 17 18 12 13 7" {...common} />
            <Polyline points="6 17 11 12 6 7" {...common} />
          </>
        );
      case "refresh":
        return (
          <>
            <Polyline points="23 4 23 10 17 10" {...common} />
            <Path d="M20.5 15a9 9 0 1 1-2.1-9.4L23 10" {...common} />
          </>
        );
      case "user":
        return (
          <>
            <Path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" {...common} />
            <Circle cx="12" cy="7" r="4" {...common} />
          </>
        );
      case "logout":
        return (
          <>
            <Path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" {...common} />
            <Polyline points="16 17 21 12 16 7" {...common} />
            <Line x1="21" y1="12" x2="9" y2="12" {...common} />
          </>
        );
      case "close":
        return (
          <>
            <Line x1="18" y1="6" x2="6" y2="18" {...common} />
            <Line x1="6" y1="6" x2="18" y2="18" {...common} />
          </>
        );
      case "menu":
        return (
          <>
            <Line x1="4" y1="6" x2="20" y2="6" {...common} />
            <Line x1="4" y1="12" x2="20" y2="12" {...common} />
            <Line x1="4" y1="18" x2="20" y2="18" {...common} />
          </>
        );
      case "send":
        return (
          <>
            <Path d="m22 2-7 20-4-9-9-4Z" {...common} />
            <Path d="M22 2 11 13" {...common} />
          </>
        );
      case "sparkles":
        return (
          <>
            <Path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3L12 3Z" {...common} />
            <Path d="M5 3v4M3 5h4M19 17v4M17 19h4" {...common} />
          </>
        );
      case "server":
        return (
          <>
            <Rect x="2" y="3" width="20" height="8" rx="2" {...common} />
            <Rect x="2" y="13" width="20" height="8" rx="2" {...common} />
            <Line x1="6" y1="7" x2="6.01" y2="7" {...common} />
            <Line x1="6" y1="17" x2="6.01" y2="17" {...common} />
          </>
        );
      case "eye":
        return (
          <>
            <Path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" {...common} />
            <Circle cx="12" cy="12" r="3" {...common} />
          </>
        );
      case "eye-off":
        return (
          <>
            <Path d="M9.88 9.88a3 3 0 1 0 4.24 4.24" {...common} />
            <Path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68" {...common} />
            <Path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61" {...common} />
            <Line x1="2" y1="2" x2="22" y2="22" {...common} />
          </>
        );
      case "key":
        return (
          <>
            <Circle cx="7.5" cy="15.5" r="4.5" {...common} />
            <Path d="m21 2-9.6 9.6" {...common} />
            <Path d="m15.5 7.5 3 3L22 7l-3-3" {...common} />
          </>
        );
      case "draft":
        return (
          <>
            <Path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" {...common} />
            <Polyline points="14 2 14 8 20 8" {...common} />
            <Path d="m9 15 2 2 4-4" {...common} />
          </>
        );
      case "more":
        return (
          <>
            <Circle cx="5" cy="12" r="1.5" {...common} />
            <Circle cx="12" cy="12" r="1.5" {...common} />
            <Circle cx="19" cy="12" r="1.5" {...common} />
          </>
        );
      case "copy":
        return (
          <>
            <Rect x="9" y="9" width="13" height="13" rx="2" {...common} />
            <Path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" {...common} />
          </>
        );
      case "download":
        return (
          <>
            <Path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" {...common} />
            <Polyline points="7 10 12 15 17 10" {...common} />
            <Line x1="12" y1="15" x2="12" y2="3" {...common} />
          </>
        );
      case "folder":
        return (
          <Path
            d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"
            {...common}
          />
        );
      case "chevron-up":
        return <Polyline points="18 15 12 9 6 15" {...common} />;
      case "chevron-right":
        return <Polyline points="9 18 15 12 9 6" {...common} />;
      case "mail":
      default:
        return (
          <>
            <Rect x="2" y="4" width="20" height="16" rx="2" {...common} />
            <Polyline points="22 6 12 13 2 6" {...common} />
          </>
        );
    }
  };

  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" accessibilityElementsHidden>
      {renderPaths()}
    </Svg>
  );
}
