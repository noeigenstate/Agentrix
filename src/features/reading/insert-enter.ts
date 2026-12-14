import { createContext, useContext } from 'react';

// The motion an insert of the feed enters with (live-arrival.ts), read by the step it draws: the feed provides it around the insert, with no box of its own.
export const InsertEnter = createContext<'user' | 'reply' | undefined>(undefined);
export const useInsertEnter = () => useContext(InsertEnter);
