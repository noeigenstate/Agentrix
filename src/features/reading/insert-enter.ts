import { createContext, useContext } from 'react';

// The motion an insert of the feed enters with (live-arrival.ts), read by the step it draws: the feed provides it around the insert, with no box of its own.
export const InsertEnter = createContext<'user' | 'reply' | undefined>(undefined);
// Whether an insert stands in the newest round, as its speaker's name says (Timeline.tsx); the feed provides it with the motion.
export const InsertLatest = createContext(true);
export const useInsertEnter = () => useContext(InsertEnter);
