import { lazy } from "react";
import "../styles/autoLabel.css";
import "../styles/labelingWork.css";

// Keep the main sidebar routes available without falling back to the full-screen loader.
export { ProjectsPage } from "./ProjectsPage";
export { RunsPage } from "./RunsPage";
export { MembersPage } from "./MembersPage";
export const AutoLabelPage = lazy(() => import("./AutoLabelPage").then(m => ({ default: m.AutoLabelPage })));
export const AutoLabelReview = lazy(() => import("./AutoLabelReview").then(m => ({ default: m.AutoLabelReview })));
export const UploadPage = lazy(() => import("./UploadPage").then(m => ({ default: m.UploadPage })));
export const ViewerPage = lazy(() => import("./Viewer").then(m => ({ default: m.ViewerPage })));
export const TrainPage = lazy(() => import("./TrainPage").then(m => ({ default: m.TrainPage })));
export const RunDetailPage = lazy(() => import("./RunDetailPage").then(m => ({ default: m.RunDetailPage })));
export const MarketRunPage = lazy(() => import("./MarketRunPage").then(m => ({ default: m.MarketRunPage })));
export const InviteAcceptPage = lazy(() => import("./InviteAcceptPage").then(m => ({ default: m.InviteAcceptPage })));
export const AdminPage = lazy(() => import("./AdminPage").then(m => ({ default: m.AdminPage })));
export const AdminMarketPage = lazy(() => import("./AdminPage").then(m => ({ default: m.AdminMarketPage })));
export const MarketPage = lazy(() => import("./MarketPage").then(m => ({ default: m.MarketPage })));
export const MarketTestPage = lazy(() => import("./MarketTestPage").then(m => ({ default: m.MarketTestPage })));
export const LabelingMarketPage = lazy(() => import("./LabelingMarketPage").then(m => ({ default: m.LabelingMarketPage })));
export const LabelingWorkPage = lazy(() => import("./LabelingWorkPage").then(m => ({ default: m.LabelingWorkPage })));
export const MyWorkPage = lazy(() => import("./MyWorkPage").then(m => ({ default: m.MyWorkPage })));
export const LabelingReviewPage = lazy(() => import("./LabelingReviewPage").then(m => ({ default: m.LabelingReviewPage })));
