"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db } from "../lib/db";

export async function enqueueRun(form: FormData): Promise<void> {
  const goal = String(form.get("goal") ?? "").trim();
  const budgetUsd = Number(form.get("budgetUsd") ?? 0);
  const maxSteps = Number(form.get("maxSteps") ?? 20);
  if (!goal) throw new Error("goal is required");
  if (!(budgetUsd > 0 && budgetUsd <= 100)) throw new Error("budget must be between 0 and 100 USD");
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 200) throw new Error("max steps must be 1-200");
  const { rows } = await db().query<{ id: string }>("SELECT tether_enqueue($1, $2, $3) AS id", [
    goal,
    maxSteps,
    Math.round(budgetUsd * 1_000_000),
  ]);
  redirect(`/runs/${rows[0]!.id}`);
}

export async function cancelRun(form: FormData): Promise<void> {
  const id = String(form.get("id"));
  await db().query("SELECT tether_cancel($1, 'cancelled from dashboard')", [id]);
  revalidatePath(`/runs/${id}`);
}
