import type { Metadata } from 'next';
import PlayingPanel from '../../../components/admin/PlayingPanel';

export const metadata: Metadata = { title: 'Playing' };

export default function AdminPlayingPage() {
  return <PlayingPanel />;
}
