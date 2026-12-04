"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

type JornadaNavItem = {
  href: string;
  label: string;
};

export function JornadaNavTabs({ items }: { items: JornadaNavItem[] }) {
  const pathname = usePathname();

  return (
    <nav
      aria-label="Ferramentas de Jornada"
      className="jornada-navigation"
    >
      {items.map((item) => (
        <Link
          key={item.href}
          href={item.href}
          aria-current={pathname === item.href ? "page" : undefined}
        >
          {item.label}
        </Link>
      ))}
    </nav>
  );
}
