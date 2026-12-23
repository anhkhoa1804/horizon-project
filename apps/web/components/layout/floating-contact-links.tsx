"use client";

import { useState } from "react";
import { usePathname } from "next/navigation";
import { MessageCircle, X } from "lucide-react";
import { CONTACT_CHANNELS } from "@/lib/contactChannels";
import { useDict } from "@/lib/i18n/client";

export function FloatingContactLinks() {
  const dict = useDict();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);

  // Contact channels already live in Homepage Chapter 07 and /report; on the
  // homepage hero and observatory dashboard the floating rail competes with
  // primary visual content and map margins.
  if (pathname === "/" || pathname === "/dashboard") return null;

  return <nav className="floating-contacts" aria-label={dict.contact.eyebrow} data-open={open} onKeyDown={(event) => { if (event.key === "Escape") setOpen(false); }}>
    <button type="button" className="floating-contacts__toggle" aria-expanded={open} aria-controls="floating-contact-channels" aria-label={dict.contact.eyebrow} onClick={() => setOpen(!open)}>
      {open ? <X aria-hidden /> : <MessageCircle aria-hidden />}
    </button>
    <ul id="floating-contact-channels" className="floating-contacts__links">
      {CONTACT_CHANNELS.map(({ key, icon: Icon, href, label }) => <li key={key}>
        <a href={href} aria-label={`${dict.contact[key]} · ${label}`} target={href.startsWith("http") ? "_blank" : undefined} rel={href.startsWith("http") ? "noopener noreferrer" : undefined} onClick={() => setOpen(false)}>
          <Icon aria-hidden /><span>{dict.contact[key]}</span>
        </a>
      </li>)}
    </ul>
  </nav>;
}
