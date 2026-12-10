'use client';
import { useState, useEffect, useCallback, useRef } from 'react';
import { OrderData } from '@/components/order-modal';
import { isUserAdmin, getUserUnit } from '@/components/unit-selector';
import { toast } from '@/components/toast';

function getUserInfo() {
  try {
    const stored = localStorage.getItem('virtuosa_user');
    if (stored) {
      const user = JSON.parse(stored);
      return { userName: user.name || 'Alguém', userId: user.id || '', userUnit: user.unit || 'SBC' };
    }
  } catch {}
  return { userName: 'Alguém', userId: '', userUnit: 'SBC' };
}

async function subscribeToPush() {
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
    if (Notification.permission === 'default') await Notification.requestPermission();
    if (Notification.permission !== 'granted') return;
    const registration = await navigator.serviceWorker.ready;
    let subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      const vapidKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
      if (!vapidKey) return;
      const urlBase64ToUint8Array = (base64String: string) => {
        const padding = '='.repeat((4 - base64String.length % 4) % 4);
        const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
        const rawData = window.atob(base64);
        return new Uint8Array([...rawData].map(c => c.charCodeAt(0)));
      };
      subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(vapidKey) });
    }
    const { userName, userId } = getUserInfo();
    await fetch('/api/push/subscribe', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: subscription.toJSON(), userId, userName }),
    });
  } catch (err) { console.error('Push subscription error:', err); }
}

export function useOrders() {
  const [orders, setOrders] = useState<OrderData[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('All');
  const [urgencyFilter, setUrgencyFilter] = useState('All');
  const [selectedUnit, setSelectedUnit] = useState(() => {
    if (typeof window === 'undefined') return 'all';
    const globalUnit = localStorage.getItem('virtuosa_global_unit');
    if (globalUnit) return globalUnit;
    return isUserAdmin() ? 'all' : getUserUnit();
  });
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingOrder, setEditingOrder] = useState<OrderData | null>(null);
  const [orderToDelete, setOrderToDelete] = useState<string | null>(null);
  const [showPrices, setShowPrices] = useState(false);
  const [approvalMessage, setApprovalMessage] = useState<string | null>(null);
  const [costRecognitionSaving, setCostRecognitionSaving] = useState(false);
  const costRecognitionPendingRef = useRef(false);

  useEffect(() => { subscribeToPush(); }, []);

  // Sync with global unit changes from header
  useEffect(() => {
    const handler = (e: Event) => {
      const unit = (e as CustomEvent).detail;
      setSelectedUnit(unit || 'all');
    };
    window.addEventListener('virtuosa-unit-change', handler);
    return () => window.removeEventListener('virtuosa-unit-change', handler);
  }, []);

  const fetchOrders = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (searchQuery) params.append('search', searchQuery);
      if (statusFilter !== 'All') params.append('status', statusFilter);
      if (urgencyFilter !== 'All') params.append('urgency', urgencyFilter);
      if (selectedUnit !== 'all') params.append('unit', selectedUnit);
      if (dateFrom) params.append('dateFrom', dateFrom);
      if (dateTo) params.append('dateTo', dateTo);
      const res = await fetch(`/api/orders?${params.toString()}`);
      if (res.ok) setOrders(await res.json());
    } catch (err) { console.error('Fetch orders error:', err); }
    finally { setLoading(false); }
  }, [searchQuery, statusFilter, urgencyFilter, selectedUnit, dateFrom, dateTo]);

  useEffect(() => { fetchOrders(); }, [fetchOrders]);

  const handleSaveOrder = async (orderData: Omit<OrderData, 'id' | 'status'>[]) => {
    const { userName, userId, userUnit } = getUserInfo();
    try {
      if (editingOrder?.id) {
        const res = await fetch('/api/orders', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: editingOrder.id, ...orderData[0], userName, userId }) });
        const data = await res.json();
        if (data.pendingApproval) {
          setApprovalMessage(data.message || 'Solicitação enviada ao administrador para aprovação.');
          setIsModalOpen(false);
          return;
        }
        if (res.ok) { setIsModalOpen(false); fetchOrders(); }
      } else {
        const res = await fetch('/api/orders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items: orderData, userName, userId, userUnit }) });
        if (res.ok) { setIsModalOpen(false); fetchOrders(); }
      }
    } catch (err) { console.error('Save order error:', err); }
  };

  const handleDeleteOrder = (id: string) => setOrderToDelete(id);

  const confirmDeleteOrder = async () => {
    if (!orderToDelete) return;
    try {
      const res = await fetch(`/api/orders?id=${orderToDelete}`, { method: 'DELETE' });
      const data = await res.json().catch(() => null);
      if (res.ok) { fetchOrders(); setOrderToDelete(null); return; }
      toast(data?.error || 'Não foi possível excluir o pedido.', 'error');
    } catch (err) { console.error('Delete order error:', err); }
  };

  const handleStatusChange = async (id: string, newStatus?: string, estimatedArrival?: string) => {
    const { userName, userId } = getUserInfo();
    const prevOrders = [...orders];
    setOrders(prev => prev.map(o => o.id === id ? { ...o, status: newStatus ?? o.status, estimatedArrival: estimatedArrival || o.estimatedArrival } : o));
    try {
      const res = await fetch('/api/orders', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, status: newStatus, estimatedArrival: estimatedArrival || undefined, userName, userId }) });
      const data = await res.json();
      if (data.pendingApproval) {
        // Revert optimistic update — non-admin can't change status directly
        setOrders(prevOrders);
        setApprovalMessage(data.message || 'Solicitação enviada ao administrador para aprovação.');
        return;
      }
      if (!res.ok) {
        setOrders(prevOrders);
        toast(data?.error || 'Não foi possível atualizar o status.', 'error');
      } else if (data.order) {
        setOrders(previous => previous.map(order => order.id === id
          ? { ...order, costRecognizedAt: data.order.costRecognizedAt }
          : order));
      }
    } catch { fetchOrders(); }
  };

  const handleCostRecognition = async (id: string, costRecognizedAt: string | null) => {
    if (costRecognitionPendingRef.current) {
      throw new Error('Aguarde a atualização em andamento.');
    }

    costRecognitionPendingRef.current = true;
    setCostRecognitionSaving(true);
    const wasAlreadyRecognized = orders.some(order => order.id === id && Boolean(order.costRecognizedAt));
    try {
      const res = await fetch('/api/orders/cost-recognition', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, costRecognizedAt }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(data?.error || 'Não foi possível atualizar o custo do pedido.');
      }

      const updatedOrder = data?.order as Partial<OrderData> | undefined;
      setOrders(prev => prev.map(order => order.id === id
        ? { ...order, ...(updatedOrder || {}), costRecognizedAt: updatedOrder?.costRecognizedAt ?? null }
        : order));
      toast(
        costRecognizedAt
          ? wasAlreadyRecognized ? 'Data do custo atualizada.' : 'Pedido lançado em Custos.'
          : 'Pedido removido de Custos.',
        'success',
      );
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Erro ao atualizar o custo do pedido.';
      toast(message, 'error');
      throw cause instanceof Error ? cause : new Error(message);
    } finally {
      costRecognitionPendingRef.current = false;
      setCostRecognitionSaving(false);
    }
  };

  const openCreateModal = () => { setEditingOrder(null); setIsModalOpen(true); };
  const openEditModal = (order: OrderData) => { setEditingOrder(order); setIsModalOpen(true); };

  // KPI computations
  const totalOrders = orders.length;
  const totalSpent = orders.filter(o => o.totalPrice).reduce((s, o) => s + (o.totalPrice || 0), 0);
  const avgPrice = totalOrders > 0 ? totalSpent / totalOrders : 0;
  const aguardando = orders.filter(o => o.status === 'Aguardando').length;
  const entregues = orders.filter(o => o.status === 'Entregue').length;

  return {
    orders, loading, searchQuery, setSearchQuery, statusFilter, setStatusFilter,
    urgencyFilter, setUrgencyFilter, selectedUnit, setSelectedUnit,
    dateFrom, setDateFrom, dateTo, setDateTo,
    isModalOpen, setIsModalOpen, editingOrder, orderToDelete, setOrderToDelete,
    showPrices, setShowPrices, handleSaveOrder, handleDeleteOrder, confirmDeleteOrder,
    handleStatusChange, openCreateModal, openEditModal,
    handleCostRecognition, costRecognitionSaving,
    totalOrders, totalSpent, avgPrice, aguardando, entregues,
    approvalMessage, setApprovalMessage,
    refreshOrders: fetchOrders,
  };
}
