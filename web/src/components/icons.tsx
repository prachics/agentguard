/** Line icons, 20 px, drawn in the current colour. */
import type { SVGProps } from "react";

function Icon({ d, ...props }: SVGProps<SVGSVGElement> & { d: string }) {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth={1.75}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}>
      <path d={d} />
    </svg>
  );
}

export const Shield = (p: SVGProps<SVGSVGElement>) =>
  <Icon {...p} d="M12 3 4.5 6v5.5c0 4.7 3.2 8.4 7.5 9.5 4.3-1.1 7.5-4.8 7.5-9.5V6L12 3Z m-3 9 2 2 4-4.5" />;
export const Gauge = (p: SVGProps<SVGSVGElement>) =>
  <Icon {...p} d="M4 14a8 8 0 1 1 16 0 M12 14l3.5-4 M4 18h16" />;
export const Inbox = (p: SVGProps<SVGSVGElement>) =>
  <Icon {...p} d="M4 13 6.5 5h11L20 13v6H4v-6Z M4 13h4.5l1 2h5l1-2H20" />;
export const List = (p: SVGProps<SVGSVGElement>) =>
  <Icon {...p} d="M9 6h11 M9 12h11 M9 18h11 M4.5 6h.01 M4.5 12h.01 M4.5 18h.01" />;
export const Scroll = (p: SVGProps<SVGSVGElement>) =>
  <Icon {...p} d="M7 4h10a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z M9 9h6 M9 13h6 M9 17h3" />;
export const Pin = (p: SVGProps<SVGSVGElement>) =>
  <Icon {...p} d="M9 4h6l-1 6 3 3H7l3-3-1-6Z M12 13v7" />;
export const Check = (p: SVGProps<SVGSVGElement>) => <Icon {...p} d="m5 12.5 4.5 4.5L19 7.5" />;
export const Cross = (p: SVGProps<SVGSVGElement>) => <Icon {...p} d="M6 6l12 12 M18 6 6 18" />;
export const Clock = (p: SVGProps<SVGSVGElement>) =>
  <Icon {...p} d="M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z M12 7.5V12l3 2" />;
export const Key = (p: SVGProps<SVGSVGElement>) =>
  <Icon {...p} d="M14.5 9.5a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z M13.5 12.5 20 19 M17 16l2-2" />;
export const LogOut = (p: SVGProps<SVGSVGElement>) =>
  <Icon {...p} d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3 M10 16l-4-4 4-4 M6 12h10" />;
export const Chevron = (p: SVGProps<SVGSVGElement>) => <Icon {...p} d="m9 6 6 6-6 6" />;
export const Wrench = (p: SVGProps<SVGSVGElement>) =>
  <Icon {...p} d="M14.5 6.5a4 4 0 0 0-5.3 5.3L4 17v3h3l5.2-5.2a4 4 0 0 0 5.3-5.3l-2.5 2.5-2.5-.5-.5-2.5 2.5-2.5Z" />;
export const Alert = (p: SVGProps<SVGSVGElement>) =>
  <Icon {...p} d="M12 4 2.5 20h19L12 4Z M12 10v4.5 M12 17.5h.01" />;
export const Play = (p: SVGProps<SVGSVGElement>) => <Icon {...p} d="M7 5v14l11-7L7 5Z" />;
export const Link = (p: SVGProps<SVGSVGElement>) =>
  <Icon {...p} d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1 M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />;
