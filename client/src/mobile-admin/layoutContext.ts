import { createContext, useContext } from 'react';

export const ActionSlot = createContext<HTMLDivElement | null | undefined>(undefined);
export function useMobileAdminLayout() {
  return useContext(ActionSlot) !== undefined;
}
