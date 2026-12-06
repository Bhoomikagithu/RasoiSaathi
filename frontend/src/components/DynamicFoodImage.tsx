"use client";

import { useEffect, useState } from "react";
import { auth } from "@/lib/firebase";

interface DynamicFoodImageProps {
  name: string;
  householdId: string;
  savedUrl?: string | null;
  className?: string;
}

export function DynamicFoodImage({
  name,
  householdId,
  savedUrl,
  className = "h-full w-full object-cover",
}: DynamicFoodImageProps) {
  const [fetchedSrc, setFetchedSrc] = useState<string | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [resolvedName, setResolvedName] = useState<string | null>(null);
  const imgSrc = savedUrl || fetchedSrc;
  const loading = !savedUrl && Boolean(name) && resolvedName !== name;

  useEffect(() => {
    if (savedUrl || !name) return;

    let cancelled = false;
    async function fetchImage() {
      try {
        const user = auth?.currentUser;
        if (!user) throw new Error("Sign in to resolve food images");
        const response = await fetch(
          `/api/resolve-image?q=${encodeURIComponent(name)}`,
          {
            headers: {
              Authorization: `Bearer ${await user.getIdToken()}`,
              "X-Household-Id": householdId,
            },
            cache: "force-cache",
          },
        );
        if (!response.ok) throw new Error(`Image lookup failed (${response.status})`);
        const data = await response.json();
        if (!cancelled) {
          const imageUrl =
            typeof data.imageUrl === "string" ? data.imageUrl : null;
          setFetchedSrc(imageUrl);
          setFailedSrc(null);
          setLoadedSrc(null);
          setResolvedName(name);
        }
      } catch (error) {
        console.error(`Could not resolve a food image for "${name}":`, error);
        if (!cancelled) {
          setFetchedSrc(null);
          setFailedSrc(null);
          setLoadedSrc(null);
          setResolvedName(name);
        }
      }
    }

    fetchImage();
    return () => {
      cancelled = true;
    };
  }, [householdId, name, savedUrl]);

  if (loading) {
    return <div aria-label={`Loading image for ${name}`} className="h-full w-full animate-pulse bg-slate-100" />;
  }

  if (imgSrc && imgSrc !== failedSrc) {
    return (
      // External catalog URLs are resolved dynamically.
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={imgSrc}
        alt={name}
        onLoad={() => setLoadedSrc(imgSrc)}
        onError={() => setFailedSrc(imgSrc)}
        className={`${className} transition-opacity duration-500 ${loadedSrc === imgSrc ? "opacity-100" : "opacity-0"}`}
      />
    );
  }

  const initials = name
    .trim()
    .split(/\s+/)
    .map((word) => word[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

  return (
    <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-[#FFF1EE] to-[#FFE2DC] text-sm font-extrabold text-[#D93829] select-none">
      {initials || "•"}
    </div>
  );
}
