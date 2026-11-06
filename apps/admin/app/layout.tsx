import type { Metadata } from 'next';
import './style.css';
export const metadata: Metadata = {title:'Codex Gateway · 控制台',description:'个人 Codex 网关、授权与请求审计'};
export default function Layout({children}:{children:React.ReactNode}) {
  return <html lang="zh-CN"><body>{children}</body></html>;
}
