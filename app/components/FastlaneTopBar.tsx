import { useState } from "react";
import { Link } from "react-router";

interface FastlaneTopBarProps {
  creditsRemaining: number;
  rightSlot?: React.ReactNode;
}

export function FastlaneTopBar({
  creditsRemaining,
  rightSlot,
}: FastlaneTopBarProps) {
  const [logoStage, setLogoStage] = useState<"svg" | "png" | "fallback">("svg");

  return (
    <header className="fl-topbar">
      <Link to="/app" className="fl-brand-link" aria-label="Fastlane Home">
        {logoStage === "svg" && (
          <img
            src="/fastlane-logo.svg"
            alt="Fastlane"
            className="fl-brand-logo"
            onError={() => setLogoStage("png")}
          />
        )}
        {logoStage === "png" && (
          <img
            src="/fastlane-logo.png"
            alt="Fastlane"
            className="fl-brand-logo"
            onError={() => setLogoStage("fallback")}
          />
        )}
        {logoStage === "fallback" && (
          <svg
            className="fl-brand-logo"
            viewBox="0 0 28 28"
            fill="none"
            aria-hidden="true"
          >
            <rect width="28" height="28" rx="7" fill="#18181B" />
            <path d="M8 9.5H21L18.5 13H6.5L8 9.5Z" fill="#F97316" />
            <path d="M6.5 15H17.5L15 18.5H5L6.5 15Z" fill="#FFFFFF" />
          </svg>
        )}
      </Link>

      <div className="fl-topbar-right">
        {rightSlot}
        <span className="fl-credits-pill">
          <span className="fl-dot fl-dot--orange" />
          {creditsRemaining} {creditsRemaining === 1 ? "credit" : "credits"}
        </span>
      </div>
    </header>
  );
}
