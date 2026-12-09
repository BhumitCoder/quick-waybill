import { configureStore, createSlice, type PayloadAction } from "@reduxjs/toolkit";
import { TypedUseSelectorHook, useDispatch, useSelector } from "react-redux";
import type { Company, Platform } from "@/components/SetupScreen";

const SETUP_KEY = "awb_setup_v1";

type SetupState = {
  companyId: string;
  platformId: string;
  status: string;
  scanAll: boolean;
  companySnapshot: Company | null;
  platformSnapshot: Platform | null;
};

const loadSetup = (): SetupState => {
  if (typeof window === "undefined") {
    return { companyId: "", platformId: "", status: "", scanAll: false, companySnapshot: null, platformSnapshot: null };
  }
  try {
    const raw = localStorage.getItem(SETUP_KEY);
    if (!raw) throw new Error("empty");
    const parsed = JSON.parse(raw) as SetupState;
    return { ...parsed, scanAll: parsed.scanAll ?? false };
  } catch {
    return { companyId: "", platformId: "", status: "", scanAll: false, companySnapshot: null, platformSnapshot: null };
  }
};

const setupSlice = createSlice({
  name: "setup",
  initialState: loadSetup(),
  reducers: {
    setCompany(state, action: PayloadAction<Company | null>) {
      const c = action.payload;
      state.companyId = c?.id ?? "";
      state.companySnapshot = c;
      // reset platform if company changed
      if (!c || !c.platforms.some((p) => p.id === state.platformId)) {
        state.platformId = "";
        state.platformSnapshot = null;
      }
    },
    setPlatform(state, action: PayloadAction<Platform | null>) {
      state.platformId = action.payload?.id ?? "";
      state.platformSnapshot = action.payload;
    },
    setStatus(state, action: PayloadAction<string>) {
      state.status = action.payload;
    },
    setScanAll(state, action: PayloadAction<boolean>) {
      state.scanAll = action.payload;
    },
    clearSetup() {
      return { companyId: "", platformId: "", status: "", scanAll: false, companySnapshot: null, platformSnapshot: null };
    },
  },
});

export const { setCompany, setPlatform, setStatus, setScanAll, clearSetup } = setupSlice.actions;

export const store = configureStore({
  reducer: {
    setup: setupSlice.reducer,
  },
  middleware: (getDefault) => getDefault({ serializableCheck: false }),
});

// Persist setup to localStorage
if (typeof window !== "undefined") {
  store.subscribe(() => {
    try {
      localStorage.setItem(SETUP_KEY, JSON.stringify(store.getState().setup));
    } catch {
      /* ignore */
    }
  });
}

export type RootState = ReturnType<typeof store.getState>;
export type AppDispatch = typeof store.dispatch;
export const useAppDispatch: () => AppDispatch = useDispatch;
export const useAppSelector: TypedUseSelectorHook<RootState> = useSelector;
