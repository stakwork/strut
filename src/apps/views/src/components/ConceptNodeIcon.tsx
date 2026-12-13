import type { SVGProps } from "react";

export interface ConceptNodeIconProps extends SVGProps<SVGSVGElement> {
  size?: number | string;
}

/** Strut's Concept Node icon: a central node connected to three satellite nodes. */
export function ConceptNodeIcon({ size, strokeWidth = 1.75, ...props }: ConceptNodeIconProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size ?? 24}
      height={size ?? 24}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...props}
    >
      <circle cx="12" cy="11.5" r="3.25" />
      <circle cx="19" cy="5" r="2" />
      <circle cx="4.5" cy="7.5" r="2" />
      <circle cx="11.5" cy="20" r="2" />
      <path d="M14.38 9.29 17.53 6.36" />
      <path d="M9.13 9.97 6.26 8.44" />
      <path d="M11.81 14.74 11.62 18" />
    </svg>
  );
}
