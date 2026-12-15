import { api } from "./client";
import type { TrackerEstimate, TrackerFixesResponse, TrackerListResponse, TrackerMotionResponse } from "@/types/api";

export const trackersApi = {
  list: () => api.get<TrackerListResponse>("/trackers"),

  fixes: (id: string, params: { since?: string; limit?: number } = {}) => {
    const search = new URLSearchParams();
    if (params.since) search.set("since", params.since);
    if (params.limit != null) search.set("limit", String(params.limit));
    const query = search.toString();
    return api.get<TrackerFixesResponse>(`/trackers/${id}/fixes${query ? `?${query}` : ""}`);
  },

  /** Every tracker with a fix in the last hour: moving, speed, heading, trail. One call. */
  motion: () => api.get<TrackerMotionResponse>("/trackers/motion"),

  estimate: (id: string, since?: string) =>
    api.get<TrackerEstimate>(`/trackers/${id}/estimate${since ? `?since=${encodeURIComponent(since)}` : ""}`),
};
