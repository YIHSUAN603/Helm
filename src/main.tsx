import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { useLanguageStore } from "./store/language";

document.documentElement.lang = useLanguageStore.getState().name;
useLanguageStore.subscribe(({ name }) => {
  document.documentElement.lang = name;
});

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
