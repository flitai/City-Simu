// 外卖策略能拿到的外部信息。D0 到 D4 不需要预测；D5 用需求预测算各分区的稀缺度。
export interface DeliveryEnv {
  /**
   * 各规划分区在第 bin 个 15 分钟时段（从首日 0 点起算）的期望下单数，按门店所在分区计。
   * 是需求模型的期望强度，不含当天的随机因子，也不是当天实际生成的订单。
   */
  storeForecast?: (bin: number) => Float64Array;
  /** 各规划分区里期望单量最大的门店所在的节点；分区里没有门店时为 -1。空闲引导的目的地 */
  hotNode?: Int32Array;
}
