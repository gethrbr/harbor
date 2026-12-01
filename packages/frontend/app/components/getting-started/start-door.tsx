import { motion, useReducedMotion } from "framer-motion";

import { SPRING_FAST, springOrFade } from "@/lib/motion";

export function StartDoor({ children }: { children: React.ReactNode }) {
  const reduced = useReducedMotion();

  return (
    <motion.section
      initial={{ opacity: 0, y: reduced ? 0 : 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={springOrFade(SPRING_FAST, reduced)}
      className="overflow-hidden rounded-2xl border border-border bg-card"
    >
      {children}
    </motion.section>
  );
}
