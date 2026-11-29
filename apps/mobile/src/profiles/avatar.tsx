import { Image, type ImageSource } from "expo-image";
import { useMemo, useState, type ReactNode } from "react";
import { StyleSheet, Text, View } from "react-native";
import type { Profile } from "@hermes-mobile/protocol";
import type { Session } from "../auth/session";
import { profileLabel } from "../ui/text";
import { useTheme } from "../ui/theme";

export function profileAvatarSource(profile: Profile | undefined, session: Session): ImageSource | undefined {
  if (!profile?.avatar_url) return;
  try {
    const url = new URL(profile.avatar_url, session.origin);
    if (url.origin !== session.origin || url.username || url.password || url.pathname !== `/mobile/v1/profiles/${encodeURIComponent(profile.profile_id)}/avatar`) return;
    return { uri: url.href, headers: { Authorization: `Bearer ${session.token}` } };
  } catch { return; }
}

function AvatarContextRing({ size, percent, children }: { size: number; percent: number; children: ReactNode }) {
  const { colors } = useTheme();
  const color = percent < 50 ? "#83C79A" : percent < 80 ? "#E9C96E" : "#E05A53";
  const circle = { width: size, height: size, borderRadius: size / 2 };
  const half = { position: "absolute", width: "50%", top: 0, bottom: 0 } as const;
  return <View style={[circle, { alignItems: "center", justifyContent: "center", boxShadow: `0px 0px 5px 1px ${color}66` }]}>
    <View pointerEvents="none" aria-hidden style={[StyleSheet.absoluteFill, { borderRadius: size / 2, overflow: "hidden", backgroundColor: colors.edge }]}>
      <View style={[StyleSheet.absoluteFill, { transform: [{ rotate: `${percent * 3.6}deg` }] }]}>
        <View style={[half, { left: 0, backgroundColor: color }]} />
      </View>
      {/* Mask the left half up to 50%, then keep the right half filled. */}
      <View style={[half, percent > 50 ? { right: 0, backgroundColor: color } : { left: 0, backgroundColor: colors.edge }]} />
      <View style={[StyleSheet.absoluteFill, { backgroundColor: color, opacity: 0.25 }]} />
    </View>
    {children}
  </View>;
}

export function ProfileAvatar({ profile, session, size = 40, contextPercent }: {
  profile?: Profile; session: Session; size?: number; contextPercent?: number;
}) {
  const { colors } = useTheme();
  const [failedProfile, setFailedProfile] = useState<Profile>();
  const source = useMemo(() => profileAvatarSource(profile, session), [profile, session]);
  const faceSize = contextPercent === undefined ? size : size - (size < 40 ? 4 : 6);
  const frame = { width: faceSize, height: faceSize, borderRadius: faceSize / 2 };
  const face = <View accessible={false} style={[frame, { backgroundColor: colors.tint, alignItems: "center", justifyContent: "center", overflow: "hidden" }]}>
    {source && failedProfile !== profile ? (
      <Image source={source} style={frame} contentFit="cover" cachePolicy="memory-disk" recyclingKey={source.uri}
        onError={() => setFailedProfile(profile)} accessible={false} />
    ) : <Text style={{ color: colors.accent, fontSize: faceSize * 0.42, fontWeight: "600" }}>
      {Array.from(profile ? profileLabel(profile) : "H")[0]}
    </Text>}
  </View>;
  return contextPercent === undefined ? face : <AvatarContextRing size={size} percent={contextPercent}>{face}</AvatarContextRing>;
}
