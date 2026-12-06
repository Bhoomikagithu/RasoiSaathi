"use client";

import React from "react";

export function RasoiLogo({ className = "h-9 w-9" }: { className?: string }) {
  return (
    <div
      className={`${className} flex shrink-0 items-center justify-center rounded-xl border border-[#E6DACB] bg-[#F4ECE4]`}
    >
      <svg
        viewBox="0 0 32 32"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className="h-5 w-5 text-[#B84A39]"
      >
        <path
          d="M11.5 11.5C11.5 9.8 12.7 9.2 12.7 7.5"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
        />
        <path
          d="M16 11C16 9 17.2 8.4 17.2 6.5"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
        />
        <path
          d="M20.5 11.5C20.5 9.8 21.7 9.2 21.7 7.5"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
        />
        <path
          d="M7 15.5H25"
          stroke="currentColor"
          strokeWidth="2.1"
          strokeLinecap="round"
        />
        <path
          d="M9 15.5V21C9 23.2091 10.7909 25 13 25H19C21.2091 25 23 23.2091 23 21V15.5"
          fill="currentColor"
          fillOpacity="0.16"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinejoin="round"
        />
      </svg>
    </div>
  );
}
