import { lazy } from "react";
import "../styles/autoLabel.css";

export const ProjectsPage = lazy(() => import("./ProjectsPage").then(m => ({ default: m.ProjectsPage })));
export const AutoLabelPage = lazy(() => import("./AutoLabelPage").then(m => ({ default: m.AutoLabelPage })));
export const AutoLabelReview = lazy(() => import("./AutoLabelReview").then(m => ({ default: m.AutoLabelReview })));
export const UploadPage = lazy(() => import("./UploadPage").then(m => ({ default: m.UploadPage })));
export const ViewerPage = lazy(() => import("./Viewer").then(m => ({ default: m.ViewerPage })));
export const TrainPage = lazy(() => import("./TrainPage").then(m => ({ default: m.TrainPage })));
export const RunsPage = lazy(() => import("./RunsPage").then(m => ({ default: m.RunsPage })));
export const RunDetailPage = lazy(() => import("./RunDetailPage").then(m => ({ default: m.RunDetailPage })));
export const MembersPage = lazy(() => import("./MembersPage").then(m => ({ default: m.MembersPage })));
export const InviteAcceptPage = lazy(() => import("./InviteAcceptPage").then(m => ({ default: m.InviteAcceptPage })));
export const AdminPage = lazy(() => import("./AdminPage").then(m => ({ default: m.AdminPage })));
export const AdminMarketPage = lazy(() => import("./AdminPage").then(m => ({ default: m.AdminMarketPage })));
export const MarketPage = lazy(() => import("./MarketPage").then(m => ({ default: m.MarketPage })));
export const LabelingMarketPage = lazy(() => import("./LabelingMarketPage").then(m => ({ default: m.LabelingMarketPage })));
