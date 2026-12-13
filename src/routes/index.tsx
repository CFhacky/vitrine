import { createFileRoute } from "@tanstack/react-router";
import { CabinetApp } from "@/components/cabinet/app";

export const Route = createFileRoute("/")({
  component: CabinetApp,
});
