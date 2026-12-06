import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Rasoi Saathi",
  description: "AI kitchen co-worker for Indian homes",
};

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  const env = process.env as Record<string, string | undefined>;
  const runtimeFirebaseConfig = {
    apiKey: env["NEXT_PUBLIC_FIREBASE_API_KEY"] || "",
    authDomain: env["NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN"] || "",
    projectId: env["NEXT_PUBLIC_FIREBASE_PROJECT_ID"] || "",
    storageBucket: env["NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET"] || "",
    messagingSenderId: env["NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID"] || "",
    appId: env["NEXT_PUBLIC_FIREBASE_APP_ID"] || "",
    firestoreDatabase: env["NEXT_PUBLIC_FIRESTORE_DATABASE"] || "",
  };
  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html: `window.__RASOI_FIREBASE_CONFIG__=${JSON.stringify(runtimeFirebaseConfig)};`,
          }}
        />
      </head>
      <body className="min-h-full flex flex-col font-sans">{children}</body>
    </html>
  );
}
