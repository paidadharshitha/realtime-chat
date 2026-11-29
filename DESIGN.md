---
name: Relay
description: Public and personal chat with ice-blue navigation and cobalt blue actions.
colors:
  primary: "#2459d3"
  primary-hover: "#1d46ac"
  accent: "#eaf8ff"
  navigation: "#dff4ff"
  navigation-surface: "#cae9f8"
  navigation-text: "#12354a"
  navigation-muted: "#24536b"
  navigation-border: "#46718a"
  navigation-focus: "#174ea6"
  selected-room: "#ffffff"
  canvas: "#ffffff"
  roster: "#f4f7fd"
  text: "#1c2940"
  muted: "#5a6880"
  border: "#dce3ef"
  control-border: "#7c8ba8"
  focus: "#2459d3"
  error: "#8b3a2a"
typography:
  body: { fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif', fontSize: "15px", lineHeight: 1.5 }
  entry-title: { fontSize: "2.55rem", fontWeight: 720, lineHeight: 1.14, letterSpacing: "-.038em" }
  room-title: { fontSize: "1.35rem", fontWeight: 710, lineHeight: 1.2, letterSpacing: "-.028em" }
rounded:
  control: "8px"
  composer: "11px"
  status: "999px"
spacing:
  conversation-desktop: "32px"
  conversation-mobile: "16px"
components:
  button-primary: { backgroundColor: "{colors.primary}", textColor: "{colors.canvas}", rounded: "{rounded.control}", padding: "7px 13px" }
  button-secondary: { backgroundColor: "{colors.canvas}", textColor: "{colors.primary-hover}", rounded: "{rounded.control}", padding: "7px 13px" }
  name-field: { backgroundColor: "{colors.canvas}", textColor: "{colors.text}", rounded: "{rounded.control}", padding: "9px 12px" }
  room-selected: { backgroundColor: "{colors.selected-room}", textColor: "{colors.navigation-text}", rounded: "{rounded.control}", padding: "8px 10px" }
  status-connected: { backgroundColor: "#eaf5ed", textColor: "#245a45", rounded: "{rounded.status}", padding: "5px 9px" }
---

# Design System — Relay

## Overview

The conversation occupies the brightest and widest surface. An ice-blue room list anchors navigation, and a pale blue member roster keeps presence in view. The message feed combines grouped authors with time labels and day dividers.

## Colors

Ice blue fills the room navigation and guest entry brand panel. The navigation uses deep blue text and icons, with a stronger blue tint for hover and room creation surfaces. The selected room uses a white fill, a defined border, and a cobalt icon. Cobalt also identifies primary actions. The Relay mark places a deep blue glyph on a pale blue tile. Connection labels pair green with Connected, amber with Reconnecting, and warm red with Disconnected. Failure feedback uses warm red text on a pale warm surface.

## Typography

Relay declares Inter and uses the platform sans-serif when Inter is unavailable. Inter is unbundled. Room and entry titles establish hierarchy, and timestamps use tabular numerals.

## Layout

The desktop workspace uses a 246px room rail, a flexible conversation, and a 260px member rail. At widths up to 1060px the roster moves into a right drawer and the room rail becomes 228px. At widths up to 760px, the room rail also becomes a drawer and the conversation inset narrows. See [desktop](docs/screenshots/refinements-desktop.jpg) and [mobile](docs/screenshots/refinements-mobile.jpg).

## Elevation & Depth

Surface colors and single-pixel borders define the workspace. Soft lateral shadows and a dim backdrop distinguish open drawers.

## Shapes

Controls use 8px corners, the composer uses 11px corners, and connection status uses pills.

## Components

Buttons use a 150ms color transition, and reduced-motion preferences suppress it. Keyboard focus uses a cobalt outline throughout the conversation and a deeper blue outline in the room rail. The composer remains below the scrolling feed.

## Collaboration surfaces

Navigation separates public rooms and personal chats, with unread counts and unique account handles. Search, shared Pins and personal Starred panels sit above the feed. Compact message actions reveal replies, pins, stars and reactions. Poll and voice composers share the composer area. Native dialogs contain account selection and room settings; the room owner can add or remove administrators. Dialogs suppress read receipts for the obscured conversation.

## Message and room refinements

Search anchors the left edge of the conversation toolbar, while related Pins and Starred actions form a right-aligned group with the same spacing and keyboard order at mobile widths. The composer has no visible shortcut caption. A pencil beside editable public-room titles opens settings, including shared General metadata. Account suggestions show identity and presence; room member selections remain separate from admin actions. Sender deletion uses a confirmation dialog and leaves no transcript placeholder.
