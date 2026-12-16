export type PlanWorkStatus = "active" | "paused" | "done";
export type AcceptedPlan = { surfaceId: string; revision: number; status: PlanWorkStatus };
export type PlanReview = {
  title: string;
  sections: string[];
  revision: number;
  status: PlanWorkStatus | "draft" | "revising" | "superseded";
};
export type PlanDocument = { markdown: string; revision: number; accepted: boolean; editable?: boolean };

export function planAction(surfaceId: string, revision: number, action: "read" | "accept" | "change" | "save", value?: string) {
  return {
    surfaceId, sourceComponentId: action, name: `plan_${action}`,
    context: { revision, ...(action === "change" && { feedback: value }) },
    ...(action === "save" && { dataModel: { markdown: value } }),
  };
}
